---
tags: [skill-creator]
max_turns: 30
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Bash]
---

Started replacing the `fileKey(userId, "")` trick with a proper `userPrefix` helper — did the DELETE /files erasure endpoint first, will migrate the rest later. Tests pass. Can you review before I PR it?
