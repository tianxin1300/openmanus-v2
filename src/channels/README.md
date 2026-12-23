Web chat (`POST /api/chat`) is the only enabled entry channel.
External integrations are strictly limited to:
- Repository operations via `MY_GITHUB_MCP` (branch, commit, PR, merge)
- Cloudflare Workers deployment (`src/orchestrator/deploy.mjs`)

Every step flows through the same execution context envelope v1, Policy binding check, `AuditRecord` DO fail-closed event ledger, and `TaskRecord` DO state machine.
