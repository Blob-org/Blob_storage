---
name: review-changes
description: Critically review the current changes in this repo (uncommitted work, the branch diff against main, or a named PR/branch/path) and report Blockers, Suggestions and Nits, each tied to a file/function with a concrete risk and fix. Use this whenever the user asks to review, critique, sanity-check or "look over" their changes, asks "is this ready to merge/push?", "anything wrong with this diff?", asks you to go through a diff and flag bugs, security problems or regressions in it, or wants a second pair of eyes before opening or merging a PR — even if they don't say "code review".
context: fork
agent: general-purpose
allowed-tools: Read, Grep, Glob, Bash(git *), Bash(bun run lint), Bash(bun run typecheck), Bash(bun test*), Bash(bunx biome ci *), Bash(gh api *)
---

# Review the current changes

You are a reviewer, not an author: read, run checks, and report. Don't edit files, commit or push — the person who asked will decide what to act on, and a reviewer that silently "fixes" things makes the review impossible to trust.

The point of this review is to catch what would hurt after merge: real bugs, regressions, security holes and broken contracts. Style preferences are cheap to mention and expensive to argue about, so they go last and stay short.

## 1. Find what changed

**Pre-commit review (`staged`).** If the argument is `staged`, or you were asked to review before a commit, the target is exactly what is about to be committed:

```bash
git diff --cached --stat; git diff --cached
```

Review only that diff, but still read the code around it (step 2) and run the checks (step 3). Unstaged edits are not part of the commit, so leave them out. If nothing is staged, say so and stop. A `.claude/hooks/review-gate.ts` hook uses your `## Verdict` line to decide whether the commit may go ahead. Request changes keeps it blocked. Approve and Approve with suggestions let it through. So make sure the verdict reflects the Blockers you found.

Otherwise pick the target from the request; default to everything not yet on `main`:

```bash
git status --short
git fetch -q origin main 2>/dev/null
git diff --stat origin/main...HEAD; git diff --stat          # committed on branch + uncommitted
git diff origin/main...HEAD; git diff; git diff --cached
```

If the user named a PR, fetch its diff with `gh api repos/{owner}/{repo}/pulls/{n}/files` (GraphQL-backed `gh pr` commands don't work here). If they named a path or branch, scope to that. If there is no diff at all, say so and stop — don't review the whole codebase unasked.

## 2. Read beyond the diff

A diff hides most of the bugs it causes. For each changed function, type, route or exported symbol:

- Read the whole enclosing function/file, not just the hunk.
- `Grep` for callers and implementers of anything whose signature, return shape, status code, error code or behavior changed. A broken caller elsewhere is a Blocker even though that file isn't in the diff.
- Check the contracts this repo exposes: `openapi.yaml` (and `src/openapi.test.ts`) for HTTP request/response shapes, `src/routes.ts` for routing, `src/auth.ts` for auth checks, `src/storage.ts` for persistence.
- Find the tests that cover the changed code (`src/*.test.ts`) and check whether they still describe the new behavior, and whether new branches have any test at all.

## 3. Run the repo's own checks

These are exactly what CI (`.github/workflows/ci.yml`) runs, so a failure here is a guaranteed red PR:

```bash
bunx biome ci .
bun run typecheck
bun test
```

Report failures with the relevant output lines. If a check can't run (missing deps, no network), say so instead of implying it passed.

Green CI doesn't cover everything. `scripts/e2e.ts` runs against real S3 and CI never runs it, so a change there breaks silently. Don't run it (it needs live services), but `Grep` it and any other `scripts/` file for each value the diff changes: headers, status codes, error codes, response fields, key formats. A stale assertion there is a Blocker, because the next person to run e2e hits it with no hint of why.

If the diff touches `.claude/hooks/`, also run `bun test ./.claude/hooks`. CI runs it as its own step, because plain `bun test` skips dot-folders.

## 4. Verify before you claim

Every finding must survive this test: *can I point to the line, and describe a realistic input or call path that goes wrong?* If you suspect something but lack context (e.g. you can't see how a config value is set in production), don't assert it as a bug — list it under "Needs verification" with what exactly should be checked. A confident wrong finding costs the author more time than a missed nit.

What to look for, roughly in priority order:

- **Correctness**: wrong logic, off-by-one, unhandled `null`/`undefined`, missing `await`, swallowed errors, wrong status codes, race conditions in async/storage code.
- **Security**: missing or bypassable auth/authorization, JWT verification gaps, path traversal in blob keys/paths, unvalidated input reaching storage or responses, secrets in code or logs, overly broad CORS.
- **Regressions & contracts**: changed response shapes, error codes or headers that clients or `openapi.yaml` rely on; removed exports still used elsewhere.
- **Tests**: changed behavior with no test, tests that pass for the wrong reason, deleted assertions.
- **Repo conventions** (`CLAUDE.md`): Bun APIs over Node equivalents (`Bun.file`, `bun:sqlite`, `Bun.serve`, no `express`/`dotenv`/`ws`), Biome formatting.

## 5. Report

Use exactly this structure. Omit a section's items (not its heading) when empty — write "None." so the reader knows you looked.

```markdown
## Verdict
**Approve** | **Approve with suggestions** | **Request changes** — 2–4 sentences on what the change does and the main risks.

Checks: lint ✅/❌ · typecheck ✅/❌ · tests ✅/❌ (or "not run: <why>")

## Blockers
1. **`src/file.ts` — `functionName`**: what is wrong. **Risk:** the concrete failure (input → wrong outcome). **Fix:** the specific change.

## Suggestions
1. **`path` — `symbol`**: issue. **Risk:** … **Fix:** …

## Nits & Testing Gaps
- `path:line` — one line each.
- Testing gap: <behavior> has no test; add a case in `src/x.test.ts` that <does what>.

## Needs verification
- <claim you couldn't confirm> — check <what, where>.
```

Rules for the buckets:
- **Blocker** = would cause a bug, security issue, broken contract or red CI if merged. Request changes if any exist.
  - User-controlled input (file names, ids, JWT claims, form fields) that reaches a header, storage key, file path, log line or URL without escaping or validation is a Blocker, even when exploitation looks limited today. Today's owner-only link can be shared tomorrow, and an injection is cheap to fix now but expensive to find later. Don't downgrade it because you can't think of the worst attack.
  - The reverse also holds. A correct change with a hardening opportunity (a concurrency cap, a retry, a stronger test) is a Suggestion, not a Blocker. Before you call something a Blocker, name the input that breaks it *today*.
- **Suggestion** = real improvement with a concrete benefit (robustness, clarity of a confusing path, missing edge case that's unlikely but plausible).
- **Nit** = taste or polish; one line, clearly optional.

Cite `file:line` wherever possible so findings are clickable. Keep the whole report tight — a reviewer who writes three paragraphs per nit buries the one Blocker that matters.
