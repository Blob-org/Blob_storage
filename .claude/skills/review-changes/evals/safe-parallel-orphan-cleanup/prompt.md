---
tags: [skill-creator]
max_turns: 30
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Bash]
---

GDPR erasure was slow for users with lots of leftover orphan blobs, so I parallelized the orphan deletion in DELETE /files and added a test. Is this safe to merge?
