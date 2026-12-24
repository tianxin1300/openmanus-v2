# Production Release and Rollback Policy

**Status:** Proposed by PR; effective only after this policy is approved and merged.  
**Scope:** The production Cloudflare Worker `openmanus-v2` and its production release process.  
**Environment rule:** Production is the only deployment target for release verification. Do not create, deploy to, or depend on a preview/staging environment as a substitute for production rollback safety.

## 1. Ordinary PRs must preserve direct rollback

An ordinary PR must not introduce a storage migration or change a persisted data structure. This is a release-blocking rule, not a preference.

The restriction covers, at minimum:

- Durable Object class lifecycle changes, including adding/removing/renaming classes, changing SQLite migrations, migration tags, or class bindings.
- D1 schema migrations, table/column/index/constraint changes, and data rewrites.
- KV, R2, Queue, or other persistent-resource replacement, deletion, renaming, or incompatible binding changes.
- Changes to persisted record shapes or serialization contracts, including TaskRecord, AuditRecord, ConnectionRecord, conversation/thread records, event envelopes, checkpoints, and indexes.
- Changes that make the currently deployed code unable to read or safely ignore data written by the immediately previous production version.

“Additive” is not automatically exempt. If an ordinary PR changes what is persisted, changes a storage binding/lifecycle, or changes the interpretation of stored records, treat it as a storage/data-structure change and stop it from entering an ordinary PR.

For every ordinary production release, the previous production Worker Version must remain directly deployable and operational against the same persistent resources and data. A code rollback must not require a reverse migration, data restore, manual repair, or forward-fix deployment.

Before merge, the PR author must explicitly state:

- No storage migration or persisted-data structure change is included.
- The previous production version can run against the post-release resources and records.
- The exact previous production Version ID has been recorded for the release runbook.

If any statement cannot be demonstrated, the change is not an ordinary PR; use the separate one-way-change process below.

## 2. One-way storage/data changes require a separate PR and approval

Any change that can prevent the previous production version from running safely is a **one-way change**, even if the forward migration is technically additive.

A one-way change must:

1. Be isolated in its own PR. Do not bundle it with unrelated UI, API, workflow, provider, or other subsystem changes.
2. Receive explicit user approval for that specific migration PR before merge. Approval of another PR, a release, or a deployment does not authorize it.
3. Describe the exact old and new storage/data structures, affected bindings/classes/tables/keys/records, migration order, expected data transformation, compatibility window, and validation evidence.
4. Include a section titled **Why this cannot be rolled back**. Identify the precise irreversible step or incompatibility, why deploying the previous Worker Version would fail or corrupt/ignore data, and what data cannot be reconstructed.
5. Provide a recovery plan: backup/export point, restore procedure, forward-repair option, expected recovery time, and operator decision points. If full restoration is impossible, state that plainly.
6. Explain the safe deployment order and the earliest point at which rollback ceases to be possible. Do not execute the irreversible step until its separate approval is recorded.

The PR description must not call a migration “reversible” merely because application code can be redeployed. Cloudflare Worker Version rollback does not roll back external resources or persisted data.

## 3. Production deployment sequence and automatic rollback

No preview deployment is part of this process. Release verification runs against production after the new Worker Version is deployed.

For each production deployment:

1. Read and record the currently active production Deployment ID and **previous Worker Version ID** immediately before deployment.
2. Confirm that the candidate is an ordinary rollback-safe release, or that its separately approved one-way-change runbook is active.
3. Deploy the candidate to production.
4. Run the production smoke suite automatically, immediately after deployment, using the production hostname and the supported production authentication path. Do not substitute a preview URL or a manually simulated result.
5. If every required smoke check passes, record the new active Version/Deployment and the complete smoke result.
6. If any required smoke check fails, times out, cannot obtain required evidence, or is skipped, automatically roll production back to the recorded previous Worker Version. Do not wait for the user to notice or approve the rollback.
7. Verify that the rollback deployment is active at 100% traffic, rerun the same smoke suite against the restored production version, and report both the original failure and rollback verification. If rollback itself fails, page/escalate immediately and report the service as unhealthy; do not claim recovery.

The rollback command for this Worker, with the actual previous Version ID substituted, is:

```sh
npx wrangler rollback <PREVIOUS_WORKER_VERSION_ID> \
  --name openmanus-v2 \
  --message "Automatic rollback: production smoke check failed"
```

Run it with the repository's authenticated Cloudflare deployment identity and the correct Worker account/configuration. The command is intentionally version-specific; do not rely on Wrangler's implicit “previous upload” selection.

Cloudflare rollback creates a new deployment using the selected Worker Version. It does **not** revert Durable Object migrations, D1/KV/R2/Queue changes, bindings/resources, or data already written. This is why ordinary PRs must preserve backward compatibility and why one-way changes require a separate approval and recovery plan.

## 4. Required production smoke checks

The release workflow must execute a deterministic, production-only smoke suite. Checks must be read-only and must not create test conversations, tasks, branches, PRs, or mutate user data.

At minimum, the suite must verify:

- Production hostname is reachable and the Worker responds within the defined timeout.
- Anonymous access is still blocked by the configured Access boundary.
- An authenticated production request succeeds through the real supported Access authentication path.
- The authenticated session/identity is recognized and scoped to the expected user/repository.
- The conversation/thread list can be loaded and persisted threads remain visible after a fresh page/session load.
- The task/status and read-only evidence surfaces required by the current production UI respond with valid, schema-conforming results.
- No critical Worker exception or required dependency failure is observed during the smoke window.

The suite must report each check as `PASS`, `FAIL`, or `NOT_RUN` with timestamp, target hostname, request/test identifier, and a concise sanitized result. `NOT_RUN`, missing credentials, timeout, missing evidence, or skipped checks are release failures and trigger automatic rollback. Never convert them to PASS.

Smoke checks must not print Access tokens, cookies, API keys, or other secrets. Test credentials must come from the production secret store and must never be embedded in source, command output, logs, PR text, or artifacts.

## 5. Mandatory deployment report

Every production deployment report must include all of the following:

| Field | Required evidence |
|---|---|
| Repository and main SHA | Exact deployed source commit |
| Candidate Worker Version | Exact new Worker Version ID |
| Deployment | Exact production Deployment ID and traffic percentage |
| Previous Worker Version | Exact active Version ID captured immediately before deployment |
| Rollback command | Fully expanded command with the actual previous Version ID; never leave the placeholder |
| Smoke checks | Per-check PASS/FAIL/NOT_RUN, timestamp, and sanitized evidence |
| Automatic rollback | Whether triggered; trigger reason; rollback Deployment ID and active Version if triggered |
| Final state | Candidate healthy at 100%, previous version restored at 100%, or explicitly unhealthy/blocked |

A deployment report without the previous Version ID, executable rollback command, and smoke-check results is incomplete. A skipped or unrun required smoke check is not a successful deployment.

## 6. PR scope and pre-merge disclosure

One PR may change **one bounded product/engineering area** only. A PR must not mix unrelated areas merely because the changes are small or share a release date. A coherent vertical slice is acceptable only when all changed files belong to that one area.

Before merge approval, the PR description must contain:

- **Area:** the single subsystem/domain being changed.
- **Changed files:** the complete exact file list.
- **Impact:** affected runtime paths, APIs, persisted data, bindings/resources, user-visible behavior, and operational workflows.
- **Out of scope:** adjacent areas intentionally not changed.
- **Rollback classification:** ordinary/direct-rollback-safe or one-way change, with evidence.
- **Validation:** current-head CI and relevant production-safe verification evidence.

If the diff spans multiple areas, split it into separate PRs with explicit dependency order. Do not merge until the file list and impact statement have been reviewed and accepted. The PR author must update the list if the diff changes after review.

## 7. Current enforcement status

This document defines the required release policy; documentation alone does not implement automation.

Until the production deployment path demonstrably:
- captures the previous active Version ID,
- runs the required production smoke suite,
- automatically invokes the version-specific rollback on any failed/NOT_RUN check, and
- verifies and reports the rollback result,

a deployment must not be represented as satisfying this policy. Do not substitute a preview environment, a manual rollback after user discovery, or a report-only checklist for automatic rollback.

## References

- [Cloudflare Workers rollback documentation](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
- [Wrangler rollback command](https://developers.cloudflare.com/workers/wrangler/commands/workers/#rollback)
