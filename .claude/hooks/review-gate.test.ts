import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { $ } from "bun";
import {
    findCommits,
    maskQuotes,
    post,
    pre,
    preReview,
    readVerdict,
    responseText,
    unreviewedCommitReason,
} from "./review-gate";

describe("findCommits", () => {
    const cwd = "/work/a";
    const dir = (command: string) =>
        findCommits(command, cwd, "/home/me")[0]?.dir ?? null;

    test("finds plain and option-prefixed commits", () => {
        expect(dir("git commit -m x")).toBe(cwd);
        expect(dir("git --no-pager commit -m x")).toBe(cwd);
        expect(dir("git -c user.name=x commit -m x")).toBe(cwd);
        expect(
            dir("git add . && git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\""),
        ).toBe(cwd);
        expect(dir('bash -c "git commit -m x"')).toBe(cwd);
    });

    test("ignores things that are not a commit", () => {
        expect(dir("git status")).toBeNull();
        expect(dir("git commit-tree abc -m x")).toBeNull();
        expect(dir("echo 'git commit'")).toBeNull();
        expect(dir('grep -rn "git commit" .')).toBeNull();
        expect(dir("git log --grep commit")).toBeNull();
    });

    test("resolves the directory from cd and -C", () => {
        expect(dir("cd ../b && git commit -m x")).toBe("/work/b");
        expect(dir('cd "../my repo" && git commit -m x')).toBe("/work/my repo");
        expect(dir("cd ~/c; git commit -m x")).toBe("/home/me/c");
        expect(dir("git -C /x/y commit -m x")).toBe("/x/y");
        expect(dir("git status\ncd ../b\ngit commit -m x")).toBe("/work/b");
        expect(dir('echo "git commit"; cd /x && git commit -m y')).toBe("/x");
    });

    test("a heredoc or escaped quote can't hide a later commit", () => {
        const heredoc =
            "git commit -F - <<EOF\nit's\nEOF\ngit commit -am x 'y'";
        expect(findCommits(heredoc, cwd).map((c) => c.args.trim())).toEqual([
            "-F - <<EOF",
            "-am x ' '",
        ]);
        const escaped = 'git commit -m "say \\"hi\\"" && git commit -am x';
        expect(findCommits(escaped, cwd)).toHaveLength(2);
    });

    test("finds every commit in a chain, each in its own directory", () => {
        const calls = findCommits(
            "git commit -m x && cd /tmp && git commit -am y",
            cwd,
        );
        expect(calls.map((c) => c.dir)).toEqual([cwd, "/tmp"]);
        expect(calls.map((c) => c.args.trim())).toEqual(["-m x", "-am y"]);
    });

    test("returns the commit's own arguments with quotes blanked", () => {
        expect(
            findCommits(
                'git commit -m "a; b" && git push',
                cwd,
            )[0]?.args.trim(),
        ).toBe('-m "    "');
    });
});

describe("unreviewedCommitReason", () => {
    test("allows commits of exactly the index", () => {
        for (const args of [
            "",
            "-m x",
            '-m "     "',
            "--allow-empty -m x",
            "--no-verify -m x",
            "-s -m x",
            "-sm x",
            "--author who -m x",
            "--fixup=abc",
            '--message="   "',
            "-F - <<EOF",
            "-m x 2>&1",
            "-m x > out.txt",
            "-uno -m x",
            "-Sabc -m x",
        ]) {
            expect(unreviewedCommitReason(args)).toBeNull();
        }
    });

    test("blocks anything that commits unstaged content", () => {
        for (const args of [
            "-a -m x",
            "-am x",
            "--all -m x",
            "-m x src/a.ts",
            "-m x -- src/a.ts",
            "-i -m x a.ts",
            "--only a.ts",
            "-p",
            "--interactive",
            "--amend --no-edit",
            "--pathspec-from-f=list -m x",
            "--al -m x",
            "--inter",
            '-m x "         "',
            "-m x '         '",
            '"  " -m x',
        ]) {
            expect(unreviewedCommitReason(args)).not.toBeNull();
        }
    });
});

describe("readVerdict / maskQuotes", () => {
    test("reads the report's verdict, never the template or a later quote", () => {
        const template =
            "## Verdict\n**Approve** | **Approve with suggestions** | **Request changes** — 2–4 sentences";
        expect(readVerdict(template)).toBeNull();
        expect(
            readVerdict(
                `${template}\n...\n## Verdict\n**Request changes**: bad`,
            ),
        ).toBe("Request changes");
        expect(
            readVerdict(
                "## Verdict\n**Request changes.** bad\n## Blockers\n1. quotes `## Verdict\n**Approve**`",
            ),
        ).toBe("Request changes");
        expect(
            readVerdict(
                "Result:\n## Verdict\n**Approve with suggestions** — ok",
            ),
        ).toBe("Approve with suggestions");
        expect(readVerdict("no report")).toBeNull();
    });

    test("finds the report inside an object response", () => {
        const response = {
            status: "completed",
            result: "## Verdict\n**Approve** — fine",
        };
        expect(readVerdict(responseText(response))).toBe("Approve");
        expect(
            readVerdict(
                responseText([
                    { type: "text", text: "## Verdict\n**Request changes**" },
                ]),
            ),
        ).toBe("Request changes");
    });

    test("keeps indices in place", () => {
        const s = `a "b c" 'd'`;
        expect(maskQuotes(s)).toBe(`a "   " ' '`);
        expect(maskQuotes(s).length).toBe(s.length);
    });
});

describe("pre/post against real repos", () => {
    let root = "";
    let repo = "";
    const git = (...args: string[]) => $`git -C ${repo} ${args}`.quiet();
    const commit = (command: string, cwd = repo) =>
        pre({ cwd, tool_input: { command } });
    const review = async (
        args: string,
        response: string,
        skill = "review-changes",
        during?: () => Promise<unknown>,
    ) => {
        const input = {
            cwd: repo,
            tool_input: { skill, args },
            tool_response: response,
        };
        await preReview(input, repo);
        await during?.();
        return post(input, repo);
    };

    beforeAll(async () => {
        root = await mkdtemp(path.join(tmpdir(), "review-gate-"));
        repo = path.join(root, "a");
        await $`git init -q ${repo}`.quiet();
        await git("config", "user.email", "t@t");
        await git("config", "user.name", "t");
        await Bun.write(
            path.join(repo, ".claude/skills/review-changes/SKILL.md"),
            "x\n",
        );
        await git("add", "-A");
        await git("commit", "-qm", "init");
    });
    afterAll(() => rm(root, { recursive: true, force: true }));

    test("a staged code change needs a passing staged review", async () => {
        await Bun.write(path.join(repo, "x.ts"), "1\n");
        await git("add", "x.ts");
        expect((await commit("git commit -m x")).allow).toBe(false);

        // A review of something else, or one that requests changes, doesn't clear it.
        expect(
            (await review("src/x.ts", "## Verdict\n**Approve**")).allow,
        ).toBe(true);
        expect((await commit("git commit -m x")).allow).toBe(false);
        expect(
            (await review("staged", "## Verdict\n**Request changes**: no"))
                .allow,
        ).toBe(false);
        expect((await review("staged", "nothing")).allow).toBe(false);
        expect((await commit("git commit -m x")).allow).toBe(false);

        expect(
            (
                await review(
                    "staged",
                    "Result:\n## Verdict\n**Approve with suggestions**",
                )
            ).allow,
        ).toBe(true);
        expect((await commit("git commit -m x")).allow).toBe(true);
        expect((await commit('git commit -m "handle --all"')).allow).toBe(true);
        // The form Claude Code writes by default, with an apostrophe in the message.
        expect(
            (
                await commit(
                    `git commit -m "$(cat <<'EOF'\nDon't break it\n\nCo-Authored-By: x\nEOF\n)"`,
                )
            ).allow,
        ).toBe(true);
        // A subshell's cd doesn't move the commit.
        expect(
            (await commit(`(cd ${root} && ls) && git commit -m x`)).allow,
        ).toBe(true);
        expect((await commit("git commit -am x")).allow).toBe(false);
        expect((await commit("git commit -m x x.ts")).allow).toBe(false);
        expect((await commit('git commit -m x "x.ts"')).allow).toBe(false);
        expect(
            (await commit("git commit -m x && git commit -am y")).allow,
        ).toBe(false);

        // Staging in the same command as the commit, or pointing git elsewhere, is refused.
        for (const command of [
            "git add x.ts && git commit -m x",
            "git add -A; git commit -m x",
            "git stash pop && git commit -m x",
            "git --git-dir /o/.git add f && git commit -m x",
            "GIT_INDEX_FILE=/tmp/i git commit -m x",
            "git --git-dir=/o/.git --work-tree=/o commit -m x",
        ]) {
            expect((await commit(command)).allow).toBe(false);
        }
        // Staging after a commit in the same command is fine.
        expect((await commit("git commit -m x && git add y.ts")).allow).toBe(
            true,
        );

        // Restaging invalidates the review.
        await Bun.write(path.join(repo, "x.ts"), "2\n");
        await git("add", "x.ts");
        expect((await commit("git commit -m x")).allow).toBe(false);
    });

    test("a review doesn't count if the staged files changed while it ran", async () => {
        await Bun.write(path.join(repo, "w.ts"), "1\n");
        await git("add", "w.ts");
        const changed = await review(
            "staged",
            "## Verdict\n**Approve**",
            "review-changes",
            async () => {
                await Bun.write(path.join(repo, "w.ts"), "2\n");
                await git("add", "w.ts");
            },
        );
        expect(changed.allow).toBe(false);
        expect((await commit("git commit -m x")).allow).toBe(false);
        await git("reset", "-q", "w.ts");
    });

    test("a rename into docs/ is not a docs-only commit", async () => {
        await git("reset", "-q");
        await Bun.write(path.join(repo, "src.ts"), "code\n");
        await git("add", "src.ts");
        await git("commit", "-qm", "add src");
        await $`mkdir -p ${path.join(repo, "docs")}`;
        await git("mv", "src.ts", "docs/src.md");
        const outcome = await commit("git commit -m move");
        expect(outcome.allow).toBe(false);
        await git("mv", "docs/src.md", "src.ts");
        await git("reset", "-q");
    });

    test("a review whose repository can't be found says so", async () => {
        const outcome = await post(
            {
                cwd: root,
                tool_input: { skill: "review-changes", args: "staged" },
                tool_response: "## Verdict\n**Approve**",
            },
            root,
        );
        expect(outcome.allow ? "" : outcome.message).toContain(
            "couldn't tell which repository",
        );
    });

    test("docs-only commits skip review, but not the gate's own files", async () => {
        await git("reset", "-q");
        await Bun.write(path.join(repo, "README.md"), "hi\n");
        await git("add", "README.md");
        expect((await commit("git commit -m docs")).allow).toBe(true);

        await git("reset", "-q");
        await Bun.write(
            path.join(repo, ".claude/skills/review-changes/SKILL.md"),
            "y\n",
        );
        await git("add", ".claude/skills/review-changes/SKILL.md");
        expect((await commit("git commit -m docs")).allow).toBe(false);

        await Bun.write(path.join(repo, "CLAUDE.md"), "rules\n");
        await git("add", "CLAUDE.md");
        expect((await commit("git commit -m docs")).allow).toBe(false);
    });

    test("an uncommitted config can't turn the gate off", async () => {
        await Bun.write(
            path.join(repo, ".claude/review-gate.json"),
            '{"skipGlobs":["**"]}',
        );
        await git("reset", "-q");
        await git("add", "x.ts");
        expect((await commit("git commit -m x")).allow).toBe(false);
    });

    test("a directory it can't resolve is blocked, not waved through", async () => {
        // Checked by message: x.ts is also staged and unreviewed here, which would deny on its own.
        for (const command of [
            "cd $REPO && git commit -m x",
            "cd - && git commit -m x",
            "cd /no/such/dir && git commit -m x",
            "pushd /tmp && popd && git commit -m x",
        ]) {
            const outcome = await commit(command);
            expect(outcome.allow ? "" : outcome.message).toContain(
                "can't tell which repository",
            );
        }
        const alias = await commit("git -c alias.ci=commit ci -m x");
        expect(alias.allow ? "" : alias.message).toContain("not a git alias");
    });

    test("repos without the skill are not gated", async () => {
        const plain = path.join(root, "plain");
        await $`git init -q ${plain}`.quiet();
        await Bun.write(path.join(plain, "z.ts"), "z\n");
        await $`git -C ${plain} add z.ts`.quiet();
        expect((await commit("git commit -m z", plain)).allow).toBe(true);
        expect(
            (await commit(`cd ${repo} && git commit -m z`, plain)).allow,
        ).toBe(false);
    });
});
