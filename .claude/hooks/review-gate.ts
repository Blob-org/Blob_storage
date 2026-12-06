#!/usr/bin/env bun
// Claude Code hook: Claude may only `git commit` content that the review-changes skill has reviewed.
//
//   pre        (PreToolUse on Bash):   blocks `git commit` unless <repo>/.git/claude-review-ok holds
//                                      the staged tree id (`git write-tree`), or only skip-listed files
//                                      are staged. Staging in the same command as the commit is refused.
//   pre-review (PreToolUse on Skill):  notes the staged tree a `review-changes staged` run starts from.
//   post       (PostToolUse on Skill): if that review's verdict is not "Request changes" and the staged
//                                      tree hasn't changed since it started, records it in the marker.
//
// Known limits: it reads the shell command as text, so git aliases from git config, `eval` of a
// built-up string and similar indirection are not recognised. It guards against honest mistakes
// (forgetting to review, restaging after it), not against someone deliberately evading it.
//
// Restaging anything changes the tree id, so an earlier review stops counting. The gate applies only
// to repos that have .claude/skills/review-changes/SKILL.md (in HEAD or the working tree). Humans
// committing in a terminal are not affected; husky keeps running the deterministic checks.
//
// Optional per-repo config, committed at .claude/review-gate.json: { "skipGlobs": ["**/*.md"] }
// It is read from HEAD, so an uncommitted edit can't switch the gate off.

import { homedir } from "node:os";
import path from "node:path";
import { $ } from "bun";

const MARKER = "claude-review-ok";
const PENDING = "claude-review-pending";
const SKILL_PATH = ".claude/skills/review-changes/SKILL.md";
const CONFIG_PATH = ".claude/review-gate.json";
const DEFAULT_SKIP_GLOBS = ["**/*.md", "docs/**"];
// The gate's own instructions are never "just docs".
const NEVER_SKIP = [".claude/**", "**/CLAUDE.md", "**/AGENTS.md"].map(
    (g) => new Bun.Glob(g),
);

export type HookInput = {
    cwd?: string;
    tool_name?: string;
    tool_input?: { command?: string; skill?: string; args?: string };
    tool_response?: unknown;
};

export type Outcome = { allow: true } | { allow: false; message: string };
const allow: Outcome = { allow: true };
const deny = (message: string): Outcome => ({ allow: false, message });

// --- command parsing (pure, exported for tests) -------------------------------------------------

const blank = (text: string) => text.replace(/[^\n]/g, " ");

/**
 * Blanks out heredoc bodies and the inside of quoted strings, keeping every index in place, so
 * an apostrophe in a commit message can't hide the commands that follow it.
 */
export function maskQuotes(command: string): string {
    const noHeredocs = command.replace(
        /(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)([\s\S]*?)(\n[ \t]*\3(?=\n|$))/g,
        (_m, head: string, _q, _tag, body: string, end: string) =>
            head + blank(body) + end,
    );
    return noHeredocs.replace(
        /"(?:\\.|[^"\\])*"|'[^']*'/g,
        (q) => `${q[0]}${blank(q.slice(1, -1))}${q[0]}`,
    );
}

// `git [global options] commit`, but not `commit-tree`/`commit-graph`.
// A word, or a quoted string (blanked by maskQuotes to quote + spaces + quote).
const WORD = String.raw`(?:"[^"]*"|'[^']*'|[^\s;&|()]+)`;
const CD = new RegExp(
    String.raw`(?:^|[;&|(\n]\s*)(?:cd|pushd)\s+(${WORD})`,
    "g",
);
// A directory that never exists, so a commit after `popd` is blocked rather than guessed.
const UNKNOWN_DIR = "/\0unknown-dir";

/** True if a `(` that is open at `at` closes before `end`: a `cd` there stays in its subshell. */
function subshellClosesBetween(text: string, at: number, end: number): boolean {
    let depth = 0;
    for (let i = at; i < end; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")" && --depth < 0) return true;
    }
    return false;
}
// git's global options before a subcommand: `-C dir`, `--git-dir dir`, `--no-pager`, `--x=y`.
const GIT_GLOBALS = String.raw`(?:\s+(?:-C|-c|--git-dir|--work-tree)\s+${WORD}|\s+--?[\w-]+(?:=${WORD})?)*`;
// `git [global options] commit`, but not `commit-tree`/`commit-graph`.
const GIT_COMMIT = new RegExp(
    String.raw`\bgit(${GIT_GLOBALS})\s+commit(?![\w-])`,
);

export type CommitCall = {
    dir: string;
    args: string;
    /** Set when something in the command changes which index or tree this commit uses. */
    unsafe?: string;
};

// A git command that changes the index (`git add`, `git -C x stash pop`, …).
const GIT_INDEX_CHANGE = new RegExp(
    String.raw`\bgit${GIT_GLOBALS}\s+(add|rm|mv|restore|reset|checkout|switch|stash|apply|am|cherry-pick|revert|merge|pull|rebase|update-index|read-tree)\b`,
);

/** Every `git commit` in a shell command, with the directory each runs in and its arguments. */
export function findCommits(
    command: string,
    cwd: string,
    home = homedir(),
): CommitCall[] {
    let text = maskQuotes(command);
    // `bash -c "git commit …"` / `sh -c` / `eval`: the commit is inside quotes; look there too.
    if (!GIT_COMMIT.test(text) && /\b(?:ba|z)?sh\s+-\w*c\b|\beval\b/.test(text))
        text = command;

    const resolve = (raw: string, base: string) =>
        path.resolve(
            base,
            raw.replace(/^["']|["']$/g, "").replace(/^~(?=$|\/)/, home),
        );
    // Read a matched word back from the original command (the masked copy has blanked quotes).
    const original = (end: number, word: string) =>
        command.slice(end - word.length, end);

    const calls: CommitCall[] = [];
    let dir = cwd;
    let from = 0;
    for (const match of text.matchAll(new RegExp(GIT_COMMIT.source, "g"))) {
        // `cd <dir>` between the previous commit and this one moves the shell for the rest of the line.
        const segment = text.slice(from, match.index);
        if (/\bpopd\b/.test(segment)) dir = UNKNOWN_DIR;
        for (const cd of segment.matchAll(CD)) {
            const end = from + (cd.index ?? 0) + cd[0].length;
            if (subshellClosesBetween(text, end, match.index)) continue; // `(cd x && …) && git commit`
            const word = cd[1] ?? "";
            dir = resolve(original(end, word), dir);
        }
        let commitDir = dir;
        const dashC = new RegExp(String.raw`-C\s+(${WORD})`).exec(
            match[1] ?? "",
        );
        if (dashC) {
            const word = dashC[1] ?? "";
            const end = match.index + 3 + (dashC.index ?? 0) + dashC[0].length;
            commitDir = resolve(original(end, word), dir);
        }
        const after = match.index + match[0].length;
        // The commit's own arguments run to the next shell operator; a heredoc body starts on the next line.
        const before = text.slice(0, match.index);
        const indexChange = GIT_INDEX_CHANGE.exec(before)?.[1];
        const env = /\b(GIT_INDEX_FILE|GIT_DIR|GIT_WORK_TREE)=/.exec(
            before,
        )?.[1];
        const elsewhere = /--(git-dir|work-tree)\b/.exec(match[1] ?? "")?.[0];
        const unsafe = indexChange
            ? `it runs \`git ${indexChange}\` in the same command, after the review saw the staged files. Stage in one Bash call, review, then commit in another`
            : env
              ? `it sets ${env}, so the commit uses a different index or repository than the one reviewed`
              : elsewhere
                ? `it uses ${elsewhere}, so the commit uses a different repository than the one reviewed`
                : undefined;
        calls.push({
            dir: commitDir,
            args: text.slice(after).split(/[;&|)\n]/)[0] ?? "",
            ...(unsafe ? { unsafe } : {}),
        });
        from = after;
    }
    return calls;
}

// Options that take a separate value (`-m msg`, `--author who`).
const VALUE_OPTIONS = new Set([
    "-m",
    "--message",
    "-F",
    "--file",
    "-C",
    "--reuse-message",
    "-c",
    "--reedit-message",
    "--author",
    "--date",
    "-t",
    "--template",
    "--cleanup",
    "--fixup",
    "--squash",
    "--trailer",
]);
// Short options that take a value; in a bundle (`-sm msg`) the rest of the bundle or the next word is it.
// Long options that commit something other than the index.
const UNSTAGED_OPTIONS = [
    "all",
    "include",
    "only",
    "patch",
    "interactive",
    "pathspec-from-file",
];
const SHORT_WITH_VALUE = new Set(["m", "F", "C", "c", "t"]);
const REDIRECT = /^\d*(?:<<<|<<-?|>>|[<>]&?|&>>?)/;

/** Why these commit arguments would commit something other than the staged tree, or null. */
export function unreviewedCommitReason(args: string): string | null {
    // Shell words: quoted parts stay glued to what is next to them (`--message="…"`).
    const tokens = args.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? [];
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i] ?? "";
        const redirect = REDIRECT.exec(t);
        if (redirect) {
            if (redirect[0] === t) i++; // `> file`: the target is the next word
            continue;
        }
        if (t === "--") return "it names files after `--`";
        // git accepts any unambiguous prefix of a long option (`--pathspec-from-f`), so match prefixes.
        const long = /^--([\w-]+)/.exec(t)?.[1];
        if (long && long.length >= 2) {
            if ("amend".startsWith(long)) {
                return `it uses \`${t}\`, which also re-commits the previous commit's changes, and those weren't part of this review. Make a new commit instead`;
            }
            if (UNSTAGED_OPTIONS.some((o) => o.startsWith(long)))
                return `it uses \`${t}\``;
        }
        if (t.startsWith("--")) {
            if (VALUE_OPTIONS.has(t)) i++;
            continue;
        }
        if (/^-[a-zA-Z]+/.test(t)) {
            for (const [k, ch] of [...t.slice(1)].entries()) {
                if ("uS".includes(ch)) break; // `-uno`, `-S<keyid>`: the rest is a value
                if ("aiop".includes(ch)) return `it uses \`-${ch}\``;
                if (SHORT_WITH_VALUE.has(ch)) {
                    if (k === t.length - 2) i++; // the value is the next word
                    break; // the rest of the bundle is the value
                }
                if (!/[a-zA-Z]/.test(ch)) break;
            }
            continue;
        }
        // Anything else, quoted or not, is a pathspec: git would commit its working-tree content.
        return `it names \`${t}\``;
    }
    return null;
}

/**
 * The verdict of a review report: a `## Verdict` heading followed by a bold verdict. The skill's own
 * template line (`**Approve** | **Approve with suggestions** | …`) never counts, so a response that
 * echoes the instructions can't open the gate; the first real verdict wins over later quotes of one.
 */
export function readVerdict(text: string): string | null {
    const re =
        /^#+\s*Verdict\s*\n+\s*\*\*(Request changes|Approve with suggestions|Approve)\b([^\n]*)/gim;
    for (const m of text.matchAll(re)) {
        if (/\|\s*\*\*/.test(m[2] ?? "")) continue; // the template, not a report
        return m[1] ?? null;
    }
    return null;
}

// --- git helpers --------------------------------------------------------------------------------

async function repoRoot(dir: string): Promise<string | null> {
    const r = await $`git -C ${dir} rev-parse --show-toplevel`
        .quiet()
        .nothrow();
    return r.exitCode === 0 ? r.text().trim() : null;
}

async function gitDir(repo: string): Promise<string> {
    return (
        await $`git -C ${repo} rev-parse --absolute-git-dir`.quiet().text()
    ).trim();
}

async function stagedTree(repo: string): Promise<string | null> {
    const r = await $`git -C ${repo} write-tree`.quiet().nothrow();
    return r.exitCode === 0 ? r.text().trim() : null;
}

async function inHead(repo: string, file: string): Promise<boolean> {
    return (
        (await $`git -C ${repo} cat-file -e HEAD:${file}`.quiet().nothrow())
            .exitCode === 0
    );
}

async function gated(repo: string): Promise<boolean> {
    return (
        (await Bun.file(path.join(repo, SKILL_PATH)).exists()) ||
        (await inHead(repo, SKILL_PATH))
    );
}

async function skipGlobs(repo: string): Promise<Bun.Glob[]> {
    const r = await $`git -C ${repo} show HEAD:${CONFIG_PATH}`
        .quiet()
        .nothrow();
    const globs =
        r.exitCode === 0
            ? ((JSON.parse(r.text()) as { skipGlobs?: string[] }).skipGlobs ??
              DEFAULT_SKIP_GLOBS)
            : DEFAULT_SKIP_GLOBS;
    return globs.map((g) => new Bun.Glob(g));
}

// --- pre: gate `git commit` ---------------------------------------------------------------------

export async function pre(input: HookInput): Promise<Outcome> {
    const command = input.tool_input?.command ?? "";
    // Aliases defined in the command itself. Aliases from git config can't be seen here (a known limit).
    if (/alias\.[\w-]+=\S*commit\b/.test(command)) {
        return deny(
            "review-gate: commit with a plain `git commit`, not a git alias, so the review gate can check it.",
        );
    }
    const commits = findCommits(command, input.cwd ?? process.cwd());
    for (const commit of commits) {
        const outcome = await checkCommit(commit);
        if (!outcome.allow) return outcome;
    }
    return allow;
}

async function checkCommit(commit: CommitCall): Promise<Outcome> {
    if (commit.unsafe) {
        return deny(
            `review-gate: this commit is blocked because ${commit.unsafe}.`,
        );
    }
    const repo = await repoRoot(commit.dir);
    if (!repo) {
        // `cd $DIR`, `cd -`, `popd`, a typo, or a misread command. Outside a repo `git commit` would
        // fail anyway, so blocking costs nothing and never lets a misread through.
        return deny(
            `review-gate: can't tell which repository this commit runs in (${commit.dir}). Commit from the repository folder with a literal path, no variables, e.g. \`cd ../blob_auth && git commit -m …\`.`,
        );
    }
    if (!(await gated(repo))) return allow;
    const name = path.basename(repo);

    const reason = unreviewedCommitReason(commit.args);
    if (reason) {
        return deny(
            `review-gate: this commit in ${name} would include changes that are not staged, because ${reason}. Stage exactly what you mean to commit with \`git add\`, run the review-changes skill with \`staged\`, then run a plain \`git commit -m …\`.`,
        );
    }

    const staged = (
        await $`git -C ${repo} diff --cached --name-only --no-renames`
            .quiet()
            .text()
    )
        .split("\n")
        .filter(Boolean);
    if (staged.length === 0) return allow; // nothing to review; git reports it itself

    const globs = await skipGlobs(repo);
    const skippable = (f: string) =>
        !NEVER_SKIP.some((g) => g.match(f)) && globs.some((g) => g.match(f));
    if (globs.length > 0 && staged.every(skippable)) return allow;

    const tree = await stagedTree(repo);
    const marker = Bun.file(path.join(await gitDir(repo), MARKER));
    if (
        tree &&
        (await marker.exists()) &&
        (await marker.text()).trim() === tree
    )
        return allow;

    return deny(
        `review-gate: the staged changes in ${name} have not passed review. Stage everything you mean to commit, run the review-changes skill for ${name} with the argument \`staged\`, fix any Blockers it reports, then commit again. Any change to the staged files after the review needs a new review.`,
    );
}

// --- post: record a passed review ---------------------------------------------------------------

function isStagedReview(input: HookInput): boolean {
    return (
        /(^|:)review-changes$/.test(input.tool_input?.skill ?? "") &&
        /\bstaged\b/.test(input.tool_input?.args ?? "")
    );
}

/** The repo a review-changes run is for: `blob_auth:review-changes` is the copy in blob_auth/. */
async function reviewRepo(
    input: HookInput,
    projectDir: string,
): Promise<string | null> {
    const skill = input.tool_input?.skill ?? "";
    if (!/(^|:)review-changes$/.test(skill)) return null;
    // Only a review of exactly the staged changes may clear the gate.
    if (!/\bstaged\b/.test(input.tool_input?.args ?? "")) return null;

    const cwd = input.cwd ?? projectDir;
    const scope = skill.includes(":")
        ? skill.slice(0, skill.lastIndexOf(":"))
        : "";
    const candidates = scope
        ? [
              path.join(projectDir, scope),
              path.join(path.dirname(projectDir), scope),
              path.join(cwd, scope),
          ]
        : [cwd, projectDir];
    for (const c of candidates) {
        if (await Bun.file(path.join(c, SKILL_PATH)).exists()) {
            const repo = await repoRoot(c);
            if (repo) return repo;
        }
    }
    return null;
}

/** All the text in a tool response, whether it is a string or an object holding strings. */
export function responseText(response: unknown): string {
    if (typeof response === "string") return response;
    if (Array.isArray(response)) return response.map(responseText).join("\n");
    if (response && typeof response === "object") {
        return Object.values(response).map(responseText).join("\n");
    }
    return "";
}

/** Notes the staged tree a review starts from, so restaging during the review doesn't count as reviewed. */
export async function preReview(
    input: HookInput,
    projectDir: string,
): Promise<Outcome> {
    if (!isStagedReview(input)) return allow;
    const repo = await reviewRepo(input, projectDir);
    if (!repo) return allow; // post explains it
    const tree = await stagedTree(repo);
    await Bun.write(path.join(await gitDir(repo), PENDING), `${tree ?? ""}\n`);
    return allow;
}

export async function post(
    input: HookInput,
    projectDir: string,
): Promise<Outcome> {
    if (!isStagedReview(input)) return allow;
    const repo = await reviewRepo(input, projectDir);
    if (!repo) {
        return deny(
            "review-gate: couldn't tell which repository this review was for, so the commit gate was not cleared. Run the repository's scoped skill (e.g. `blob_auth:review-changes staged`) or run it from inside the repository.",
        );
    }

    const verdict = readVerdict(responseText(input.tool_response));
    if (!verdict) {
        return deny(
            "review-gate: the review returned no Verdict, so the commit gate was not cleared. Run the review-changes skill again with `staged`.",
        );
    }
    if (/request changes/i.test(verdict)) {
        return deny(
            "review-gate: the review requested changes, so the commit stays blocked. Fix the Blockers, restage, and run the review-changes skill with `staged` again.",
        );
    }

    const dir = await gitDir(repo);
    const pending = Bun.file(path.join(dir, PENDING));
    const started = (await pending.exists())
        ? (await pending.text()).trim()
        : "";
    await pending.delete().catch(() => {});
    const tree = await stagedTree(repo);
    if (!tree || tree !== started) {
        return deny(
            "review-gate: the staged files changed while the review ran, so it doesn't cover them. Run the review-changes skill with `staged` again.",
        );
    }
    await Bun.write(path.join(dir, MARKER), `${tree}\n`);
    return allow;
}

// --- entry point --------------------------------------------------------------------------------

if (import.meta.main) {
    const mode = process.argv[2];
    let outcome: Outcome;
    try {
        const input = (await Bun.stdin.json()) as HookInput;
        const projectDir =
            process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd();
        outcome =
            mode === "post"
                ? await post(input, projectDir)
                : mode === "pre-review"
                  ? await preReview(input, projectDir)
                  : await pre(input);
    } catch (error) {
        // A broken gate blocks rather than waving everything through (exit 1 would not block).
        outcome = deny(
            `review-gate: the hook failed (${String(error)}), so the commit is blocked. Fix .claude/hooks/review-gate.ts or .claude/review-gate.json.`,
        );
    }
    if (!outcome.allow) {
        console.error(outcome.message);
        process.exit(2);
    }
}
