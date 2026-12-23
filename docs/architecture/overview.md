# V2 canonical architecture

## Single command and execution path

Chat is the sole user work-entry surface. The chat handler classifies a message as conversation or work. Work uses one path: server-authenticated identity → versioned execution envelope → Policy decision → append-only Audit event → per-user/repository/task Durable Object → dynamic model plan → temporary Git branch → exact Blob patch → branch CI → PR → AWAITING_APPROVAL.

The POST /api/tasks endpoint is a thin API alias to the same orchestrator. It is not a second executor. Status, Diff, cancel, and approval operate on the same task record. There is one task state machine, one policy entry point, and one audit writer.

## Ownership

- contracts/v1: execution envelope, task state, event schema, manifest.
- identity: Cloudflare Access JWT validation.
- policy: sole Default Deny authorization decision.
- audit: append-only event writer; audit failure blocks side effects.
- workflow: sole task state machine and Durable Object task record.
- orchestrator: sole chat/work classifier and task execution path.
- providers: OpenAI model provider; API key from Worker Secret only.
- tools: GitHub Git Data API, bounded Blob reads, exact unique-match patches, Actions and PR.
- frontend/workbench: one componentized chat surface, dynamic progress, Diff and approval views.
- agent: single-agent cognition boundary.
- memory/channels: future scoped boundaries; no parallel task runtime.

## State and authority

The task lifecycle is RECEIVED → CONTEXT_BOUND → PLANNED → AUTHORIZED → ASSIGNED → EXECUTING → VERIFYING → AWAITING_APPROVAL → DELIVERED, with FAILED/BLOCKED/CANCELLED/TIMED_OUT/PARTIALLY_DELIVERED outcomes. The server validates transitions.

The model may generate and revise only model-owned plan nodes. Verification, PR, and approval nodes are server-owned and model submissions with reserved IDs are discarded. The server marks verification complete only after branch CI succeeds, and PR complete only after GitHub confirms PR creation. Approval records user intent but does not merge or deploy.

## Isolation and secrets

Task Durable Object identity is derived from authenticated user + repository + task_id. Request-body identity claims are ignored. Repository writes are restricted to AUTH_ALLOWED_REPOS and temporary branches. OPENAI_API_KEY and GITHUB_TOKEN are Worker Secrets, never source or browser values. The old repository Relay and layered planner are not reused.
