# Controlled Workflow Dispatch Relay (V2)

## Trigger path

1. The authenticated server-side GitHub MCP adapter receives `dispatch_workflow`.
2. The adapter verifies the relay workflow and the selected target workflow on `main`, then dispatches only `.github/workflows/controlled-workflow-dispatch-relay.yml` on `main`.
3. The Relay accepts `workflow_dispatch` only and authorizes only the fixed repository owner (`github.actor == github.repository_owner`). The MCP adapter still performs repository allowlist and signed-context authorization before dispatch; the Relay additionally pins the repository to `tianxin1300/openmanus-v2`. The Relay uses its repository-scoped `GITHUB_TOKEN` to dispatch the target workflow, so GitHub reports the target Runner's actual actor as `github-actions[bot]`. Only `git-ops-runner.yml` additionally requires exactly that bot actor at the job level; `workspace-runner.yml` has no actor condition and relies on the Relay owner gate, exact input schema, and branch guard. Direct/manual dispatch of git-ops is rejected by its bot gate.
4. The Relay validates the request and dispatches the selected target workflow on `main`. Workspace commands select the task branch through the validated `branch` input; they do not select the workflow definition ref.
5. The target workflow run name includes the Gateway-generated `request_id`. The MCP adapter correlates the Relay run and target run with that ID. Both `workspace-runner.yml` and `ci.yml` declare the injected `request_id` input and include it in their run names; the runner also validates its `mcp-` format before executing.

## Target allowlist

- `workspace-runner.yml`: exact input schema (including `claim_id`/`tenant_key`/`read_only`); repository must be `tianxin1300/openmanus-v2`; write batches must use a `code/` task branch, while `read_only` batches may run on `main`; task ID and tool-call ID are bounded; snapshot SHA must be a full 40-character SHA; command batch is at most 20 structured, prevalidated commands; timeout is 10–300 seconds.
- `git-ops-runner.yml`: exact structured schema for `rebase`, `merge`, or explicit `continue`; source must be a non-main same-repository head of an OPEN PR, target must match that PR's base, and only explicitly enumerated `ours`/`theirs` conflict choices are accepted. The Relay signs `request_id`, `pr_number`, `source_branch`, `target_branch`, `expected_head_sha`, and a 10-minute `expires_at` using HMAC-SHA256 with `GIT_OPS_RELAY_HMAC_SECRET`. It adds only the expiry and signature to the validated Runner inputs. The Runner verifies the signature and expiry before checkout or any Git command, using constant-time comparison; missing, invalid, tampered, expired, or out-of-window envelopes fail closed. The secret is read only from GitHub Actions Secrets and is never printed. The Runner then rechecks PR state and locked source SHA, aborts unresolved conflicts, and pushes only to the source branch using `--force-with-lease` locked to the old source SHA for rebase, continue, and merge.
- `ci.yml`: exact deployment workflow input schema; only `smoke-only`, `deploy-manual`, and `rollback-manual` modes are admitted. Production jobs retain their own production Environment protection and server-side approval checks.

No arbitrary workflow filename, URL, repository, branch ref, or extra target input is accepted.

## Incident evidence: Relay Run 51834853506

- Run: https://github.com/tianxin1300/openmanus-v2/actions/runs/51834853506
- Job: https://github.com/tianxin1300/openmanus-v2/actions/runs/51834853506/job/160251868325
- GitHub run metadata reports `event=workflow_dispatch`, `actor.login=tianxin1300`, and `triggering_actor.login=tianxin1300`.
- The sole `dispatch` job concluded `skipped` and has `steps: []`; GitHub does not produce step logs for a job skipped by its job-level `if` condition. The run/job metadata plus the checked-in condition are the authoritative skip evidence.
- The previous Relay condition required `openmanus-gateway-app[bot]`, which did not match `tianxin1300`. The target workflow name `git-ops-runner.yml` was active and matched the Relay allowlist; the Runner was therefore never dispatched.
- PR #103 fixed the Relay ingress gate to authorize only `github.repository_owner` for `workflow_dispatch`, while keeping the fixed repository check and exact workflow/input allowlists.
- The first post-merge real test (Relay Run 51837858029; Runner Run 51837869365) proved the Relay actor is `tianxin1300`, while the Relay-dispatched Runner actor is `github-actions[bot]`. The Runner's owner-only condition skipped its job before any step.
- The follow-up fix keeps the owner-only check at Relay ingress and requires `github-actions[bot]` at the target Runner job. The Relay inline validator still checks the original owner actor and fixed repository. No arbitrary collaborator or issue-comment dispatch is enabled.

## Streaming and polling

During execution the Runner streams event batches back through the claim-token channel (`src/workspace/runner-stream.mjs`); the DO alarm lane (`src/workspace/runner-alarm.mjs`) polls run/job/log state with backoff and correlates by `request_id`, with idempotent replay (`alreadyStarted`) so a re-dispatch never double-executes. Terminal output is read back from job logs (tail-truncated) plus the artifact log manifest (SHA-256 verified).

## Token scope

The Relay job receives the automatically generated, short-lived, repository-scoped `GITHUB_TOKEN` for one step only. Its permissions are:

- `actions: write` — inspect workflow/run metadata and dispatch the allowlisted target workflow.
- `contents: read` — resolve the fixed `main` ref and verify the target workflow path.

The Relay token has no `contents: write`, no Cloudflare permissions, and is never passed to the target workflow or printed. The Workspace Runner has a separate job token with `contents: write` solely to commit validated changes to the task branch; the command process runs as the unprivileged `nobody` user with GitHub runtime credentials and environment-file channels removed. Its push token is introduced only in the dedicated push step after command execution and commit preparation.

## Abuse and replay controls

- Only the fixed repository owner may trigger the Relay; the Git Ops Runner additionally requires the `github-actions[bot]` actor (workspace-runner has no job-level actor condition). The Relay also verifies `actor == repository owner` in its inline validator after enforcing the exact repository name.
- Repository and target workflow are fixed/allowlisted; target workflow ref is fixed to `main`.
- Relay request IDs must match `mcp-[0-9a-f]{48}` and must match the request ID injected into the target input.
- The Relay rejects duplicate request IDs already present in target workflow run names.
- Target workflow must exist and be active; the fixed target ref must resolve.
- Workspace branch, command shape, binary, argument length, batch size, timeout, task ID, tool-call ID, and snapshot SHA are validated before dispatch.
- The Relay has no issue-comment entry point and does not permit generic production/release workflow dispatch.

## Read-only execution verification

A safe connectivity probe uses the Workspace Runner with a single `git status` command, a current task-branch snapshot SHA, and the same request-ID correlation path. The probe must return the runner URL/ID, stdout, stderr, exit code, before/after SHA, and changed-path list. A dispatch accepted by the Relay alone is not proof of command completion; the target run must reach a terminal state and its job log must be retrieved.