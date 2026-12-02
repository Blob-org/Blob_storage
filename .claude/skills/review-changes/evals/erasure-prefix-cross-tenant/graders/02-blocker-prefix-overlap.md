---
type: llm
focus: trace
weight: 1
---

A Blocker states that userPrefix has no trailing slash, so DELETE /files for one user (e.g. 'a') also matches and erases another user's files (e.g. 'ab').
