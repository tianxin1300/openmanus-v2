# OpenManus V2
Clean implementation of the V2 architecture. No legacy openmanus-gateway Relay or layered planner is imported, wrapped, reserved, or depended upon. ACP, Agent Network, Marketplace, and Agent Store are out of scope.

Cloudflare Worker + Durable Objects + static componentized frontend. Cloudflare Access JWT is the login boundary. Configure vars CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD, AUTH_ALLOWED_REPOS, OPENAI_MODEL; add OPENAI_API_KEY and GITHUB_TOKEN as Worker Secrets only.

POST /api/chat is the single user command entry. It classifies chat/work and routes work through one execution context, Policy, Audit, workflow state machine, Durable Object task record, dynamic plan and approval gate. POST /api/tasks is only an API alias to that same orchestrator. Status, Diff, cancellation and approval operate on that same task record. Tasks are keyed by authenticated user + repo + task_id.

GitHub operations use Git Data API, bounded Blob chunk reads, exact unique-match patches, temporary branches and CI-before-PR. It stops at AWAITING_APPROVAL. Approval does not merge or deploy.

Configure Cloudflare Access issuer/AUD, AUTH_ALLOWED_REPOS (comma-separated), OPENAI_API_KEY Secret and GITHUB_TOKEN Secret. The GitHub token needs Contents write, Pull Requests write, Actions read. Credentials never enter source, browser assets, task state, audit, logs or PRs.

Node 20+: npm test; npm run check:lines; npm run scan:secrets.

Project documents: [V2 architecture](docs/ARCHITECTURE.md) · [Project memory](docs/PROJECT-MEMORY.md) · [Engineering rules](AGENTS.md).
