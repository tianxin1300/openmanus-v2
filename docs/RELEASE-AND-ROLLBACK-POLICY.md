# Production Release and Rollback Policy

**Status:** Proposed for review; effective only after explicit approval and merge.  
**Baseline:** V37 production baseline, restored to the pre-PR #37 state.  
**Scope:** Production Worker `openmanus-v2` and its release pipeline. No preview/staging environment is used as a substitute for production verification.

## Rule 1 — Ordinary PRs must preserve direct rollback

An ordinary PR must not introduce a storage migration or change a persisted data structure. This includes Durable Object classes or migrations, D1 schema, KV/R2/Queue resources and bindings, persisted record shapes, serialization contracts, task/thread indexes, and compatibility changes that prevent the previous production Worker Version from reading existing data.

The previous production Worker Version must remain directly deployable against the same resources and records. A code rollback must not require a reverse migration, data restore, manual repair, or forward-fix deployment. Every ordinary PR must explicitly state that it contains no storage/data-structure change and that the previous production version remains compatible.

## Rule 2 — One-way storage/data changes require a separate PR and separate approval

Any change that can prevent the previous production version from running safely is a one-way change, even if described as additive.

It must be isolated in its own PR and receive explicit approval for that specific change before merge. Its PR must describe the old/new structures, affected resources and records, migration order, compatibility window, validation evidence, and a section titled **Why this cannot be rolled back**. It must also provide a backup/export point, restore or forward-repair plan, recovery time, and the earliest point at which rollback ceases to be possible. Approval of another PR or deployment does not authorize it.

## Rule 3 — One PR, one bounded area, complete disclosure

A PR may change one bounded product/engineering area only. Before approval, its description must include the exact changed-file list, area, runtime and operational impact, persisted-data/binding impact, out-of-scope areas, rollback classification, and current-head validation evidence. If the diff crosses areas, split it. Update the file list whenever the diff changes.

## Production deployment gate and automatic rollback

The implementation lives in `.github/workflows/ci.yml`; this policy is not satisfied by documentation alone.

For a push to `main`, the production pipeline must:

1. Fail before deployment unless the Cloudflare API token and both Access Service Token secrets are present and usable. The Access Service Token must be permitted by a Service Auth policy on the production Access application.
2. Read the active production deployment immediately before deployment. Require exactly one active version at 100% traffic and record its deployment ID and Worker Version ID. If that evidence cannot be obtained, do not deploy.
3. Deploy the candidate to production, then verify the candidate is the active 100% version.
4. Run the mandatory production smoke checks: anonymous Access is blocked; the real Access Service Token authenticates and resolves an application principal; and a fresh, read-only request can load the repository-scoped task/thread index.
5. Emit a timestamp, production hostname, request/test identifier, and PASS/FAIL/NOT_RUN for each check. Missing credentials, timeout, invalid response, or any NOT_RUN is a failure. No post-deployment smoke check may be conditionally skipped.
6. On any candidate verification or smoke failure, automatically run `wrangler rollback <captured-previous-version-id>`. Verify that a new production deployment serves the captured previous version at 100% traffic, then rerun the same smoke checks against it. If rollback or its verification fails, fail the job and report the service as unhealthy. Even when rollback succeeds, the candidate release job remains failed.
7. On success, report the previous and candidate Version IDs, deployment IDs, traffic percentages, and per-check results.

The rollback operation is version-specific. It does not reverse Durable Object migrations, resource/binding changes, or persisted data; Rule 1 is therefore a prerequisite for ordinary releases. Production deployment is never triggered by a pull_request event. Merging to `main` remains a separate user approval boundary.

## Required GitHub Environment configuration

The `production` Environment must contain:

- `CLOUDFLARE_API_TOKEN`: active token with Workers Scripts Read and Workers Scripts Write permissions for this Worker/account.
- `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`: credentials for a Service Token allowed by the production Access application's Service Auth policy.
- `CF_ACCOUNT_ID` as an Environment variable (or the account ID already defined in `wrangler.toml`).

Secrets must remain in the GitHub Environment secret store and must never appear in source, logs, PR text, or artifacts. If the Access credentials or policy are absent, deployment must stop before changing production.

## References

- [Cloudflare Workers rollback command](https://developers.cloudflare.com/workers/wrangler/commands/workers/#rollback)
- [Cloudflare List Worker Deployments API](https://developers.cloudflare.com/api/workers/deployments/methods/list/)
## Branch cleanup policy

The repository-level **Automatically delete head branches** setting is required for merged PRs. The setting was read from the GitHub repository API on 2026-12-24 and is currently `false`. The available GitHub connection exposes repository reads but no repository-settings update operation, so this setting has not been changed. A repository administrator must enable it at:

`Settings → General → Pull Requests → Automatically delete head branches`

A separate workflow, `.github/workflows/cleanup-closed-pr-branch.yml`, handles PRs closed without merging. It deletes only the source branch when all of the following are true: the PR is not merged; the source repository is this repository (not a fork); the branch exists; the branch is neither `main` nor the repository default branch; and GitHub reports the branch as unprotected. It verifies the branch is absent after deletion. Any lookup or deletion error other than an already-absent branch fails closed. The workflow never deletes a fork branch, default branch, or protected branch.

The CI browser smoke also verifies the rendered home screen, not just API responses: the repository filter label and its selected menu item must both be `全部仓库`, and at least two real fixture thread rows must render with task IDs and visible titles. This catches a UI filter regression even when the task-list API is healthy.
