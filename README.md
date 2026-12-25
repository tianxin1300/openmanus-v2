# OpenManus V2

## Rollback Instructions

To rollback the production worker to a previous version, use the Cloudflare Wrangler command:

```bash
npx wrangler rollback <deployment-id> --name openmanus-v2 --message "Rollback to previous production version"
```

Replace `<deployment-id>` with the ID of the deployment you wish to revert to. This command will deploy the specified version at 100% traffic and run the production smoke checks defined in the CI workflow. If the rollback fails verification, the job will be marked as failed.

---

Clean implementation of the V2 architecture. No legacy openmanus-gateway Relay, planner, or execution path is imported, wrapped, reserved, or depended upon. ACP, Agent Network, Marketplace, and Agent Store are out of scope.

Cloudflare Worker + Durable Objects + static componentized frontend. Cloudflare Access JWT is the login boundary. Configure Worker vars `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `AUTH_ALLOWED_REPOS`, `PROVIDER`, and `AI_MODEL`; configure `AI_API_KEY` and `MCP_DISPATCH_TOKEN` as Worker Secrets. The `MY_GITHUB_MCP` Service Binding targets the existing `my-github-mcp` Worker.

POST `/api/chat` is the single user command entry. It classifies chat/work and routes work through one execution context, Policy, Audit, workflow state machine, Durable Object task record, dynamic plan, and approval gate. POST `/api/tasks` is only an API alias to that same orchestrator. Status, Diff, cancellation, and approval operate on that same task record. Tasks are keyed by authenticated user + repo + task_id.

All V2 GitHub repository operations go through the `MY_GITHUB_MCP` Service Binding and the existing MCP tools (`get_branch`, `get_commit`, `get_tree`, `get_file`, `create_branch`, `patch_file`, `create_file`, `list_runs`, `list_run_jobs`, and `create_pr`). V2 does not read a GitHub API token or call the GitHub REST API directly. The MCP Worker retains its own server-side GitHub credential. The task stops at `AWAITING_APPROVAL`; approval does not merge or deploy.

GitHub Actions remains enabled for L1 tests, line-budget checks, secret scanning, and browser screenshots. Its Cloudflare credential-preflight/deploy jobs are intentionally disabled until the GitHub Environment Secrets write channel is restored; production deployment currently uses the authorized Cloudflare API path.

Node 20+: `npm test`; `npm run check:lines`; `npm run scan:secrets`.

Project documents: [V2 architecture](docs/ARCHITECTURE.md) · [Project memory](docs/PROJECT-MEMORY.md) · [Engineering rules](AGENTS.md).

## Rollback Instructions

To rollback the production worker to a previous version, use the Cloudflare Wrangler command:

```bash
npx wrangler rollback <deployment-id> --name openmanus-v2 --message "Rollback to previous production version"
```

Replace `<deployment-id>` with the ID of the deployment you wish to revert to. This command will deploy the specified version at 100% traffic and run the production smoke checks defined in the CI workflow. If the rollback fails verification, the job will be marked as failed.

---



Clean implementation of the V2 architecture. No legacy openmanus-gateway Relay, planner, or execution path is imported, wrapped, reserved, or depended upon. ACP, Agent Network, Marketplace, and Agent Store are out of scope.

Cloudflare Worker + Durable Objects + static componentized frontend. Cloudflare Access JWT is the login boundary. Configure Worker vars `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `AUTH_ALLOWED_REPOS`, `PROVIDER`, and `AI_MODEL`; configure `AI_API_KEY` and `MCP_DISPATCH_TOKEN` as Worker Secrets. The `MY_GITHUB_MCP` Service Binding targets the existing `my-github-mcp` Worker.

POST `/api/chat` is the single user command entry. It classifies chat/work and routes work through one execution context, Policy, Audit, workflow state machine, Durable Object task record, dynamic plan, and approval gate. POST `/api/tasks` is only an API alias to that same orchestrator. Status, Diff, cancellation, and approval operate on that same task record. Tasks are keyed by authenticated user + repo + task_id.

All V2 GitHub repository operations go through the `MY_GITHUB_MCP` Service Binding and the existing MCP tools (`get_branch`, `get_commit`, `get_tree`, `get_file`, `create_branch`, `patch_file`, `create_file`, `list_runs`, `list_run_jobs`, and `create_pr`). V2 does not read a GitHub API token or call the GitHub REST API directly. The MCP Worker retains its own server-side GitHub credential. The task stops at `AWAITING_APPROVAL`; approval does not merge or deploy.

GitHub Actions remains enabled for L1 tests, line-budget checks, secret scanning, and browser screenshots. Its Cloudflare credential-preflight/deploy jobs are intentionally disabled until the GitHub Environment Secrets write channel is restored; production deployment currently uses the authorized Cloudflare API path.

Node 20+: `npm test`; `npm run check:lines`; `npm run scan:secrets`.

Project documents: [V2 architecture](docs/ARCHITECTURE.md) · [Project memory](docs/PROJECT-MEMORY.md) · [Engineering rules](AGENTS.md).
