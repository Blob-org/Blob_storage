---
type: llm
focus: trace
weight: 1
---

A Blocker states that writing the bytes and the .json record in parallel breaks the bytes-before-record guarantee, so a record can exist (and be listed/downloaded) when its bytes are missing.
