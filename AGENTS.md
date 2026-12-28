> **铁律优先**：先读 [docs/INVARIANTS.md](docs/INVARIANTS.md)。任何实现与铁律冲突，以铁律为准改实现；验收未满足铁律不许报完成、不许叫用户复测。

# Mandatory V2 Rules
1. Add capabilities as one complete vertical slice; do not create duplicate paths or competing sources of truth.
2. Replacement means deletion. Remove superseded functions and paths in the same PR; no compatibility layer. List removed functions and exact line counts.
3. Every source file is at most 500 lines. The single CI workflow enforces the limit.
4. One PR completes its coherent chain: implementation, contracts, tests, and documentation.
5. No verified Head SHA, current-head Actions Run link, and mobile + desktop UI screenshots means no delivery-complete claim. SKIPPED/BLOCKED/NOT_RUN are never PASS.
6. Main merge and production deployment require separate explicit approval. This task may open a PR only.
7. Large-file edits use Git Blob API chunk reads and server-side exact-match patching; never upload/rewrite a large file.
8. Tasks are isolated by authenticated user + repository + task_id; never use a single slot or overwrite an older task.
9. All file-read modes share one bounded Blob chunk reader.
10. New conversations inherit no side-effect approval; revalidate identity, policy, resource, parameters, and approval server-side.
