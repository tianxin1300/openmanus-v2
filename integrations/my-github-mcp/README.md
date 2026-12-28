# my-github-mcp Worker

This directory contains the standalone Cloudflare Worker that exposes the repository's
GitHub MCP tools. It is deployed independently from the `openmanus-gateway` Worker.

## Workers Builds configuration

The Cloudflare Workers Builds configuration is attached to the existing production
script `my-github-mcp` and the GitHub repository
`tianxin1300/openmanus-gateway`.

| Setting | Value |
| --- | --- |
| Production branch | `main` |
| Root directory | `/integrations/my-github-mcp` |
| Path include filter | `integrations/my-github-mcp/**` |
| Path exclude filter | None |
| Build command | `echo 'No build step required'` |
| Deploy command | `npx wrangler deploy` |
| Wrangler configuration | `integrations/my-github-mcp/wrangler.toml` |
| Wrangler entrypoint | `worker.js` |
| Worker script name | `my-github-mcp` |

Automatic builds are enabled. A push to `main` triggers this Worker build only when
the changed paths match `integrations/my-github-mcp/**`. Changes elsewhere in the
monorepo (including the Gateway root) do not trigger this Worker build.

The dedicated Wrangler file is required: do not run this deployment from the
repository root, whose `wrangler.toml` targets `openmanus-gateway`. The
`keep_vars = true` setting preserves existing production variables and bindings.

## GitHub Actions deployment and one-chain cutover

The target deployment source is now this repository's
`integrations/my-github-mcp/` directory. The workflow
`.github/workflows/deploy-mcp-worker.yml` validates pull requests and deploys
only after a push to `main` that changes this directory (or the workflow itself).
It uses GitHub Actions Environment `production` secrets
`CLOUDFLARE_API_TOKEN` and `MCP_DISPATCH_TOKEN`; no credential value belongs in
chat, source, Vars, artifacts, or logs. It preserves existing Worker bindings and
Vars with the dedicated Wrangler configuration and `--keep-vars`.

**Automated fail-closed cutover check before deployment:**

The deploy job checks the production Environment Secrets `CLOUDFLARE_API_TOKEN`
and `MCP_DISPATCH_TOKEN` for presence only. It never prints or reads their
values into logs or artifacts. Missing secrets are reported by exact name and
stop the job before any Cloudflare mutation.

Using `CLOUDFLARE_API_TOKEN`, the job then queries the Cloudflare API directly:
the `my-github-mcp` Workers Builds configuration endpoint must return HTTP 404,
and its `triggers` endpoint must return HTTP 200 with an empty result array.
Any other status, API error, or remaining trigger fails closed before deploy.
No manually maintained `MCP_LEGACY_WORKERS_BUILDS_DISABLED` variable is needed.
The check does not delete the Worker, script, Secrets, Vars, service bindings,
or runtime bindings.

After deployment, the workflow proves a single 100% production Version and calls
the production MCP `tools/list` endpoint using the Actions Secret. It parses
the `TOOLS` declaration in `worker.js` and fails unless the live count and every
tool name match exactly. A mismatch triggers rollback to the exact pre-deploy
Version, verifies that Version is back at 100%, and leaves the Actions run failed.


## Runtime credentials and bindings

Production requires the existing `MCP_DISPATCH_TOKEN` and the server-side `GATEWAY_GITHUB_TOKEN` secret-text bindings. Both values are provisioned in Cloudflare and must never be placed in this repository,
a Wrangler `[vars]` section, build environment variables, documentation, or logs.
The Wrangler configuration deliberately contains no secret value. Do not replace,
recreate, or print either production secret as part of routine builds.

## MCP tool inventory

## Tool permission matrix

The Worker declaration is the schema and risk-label source of truth; V2 policy and signed task context enforce the effective caller scope. The matrix below describes the server-side boundary, not a grant of user permissions.

| Capability group | Read operations | Mutating operations | Enforcement |
| --- | --- | --- | --- |
| Repository and branches | `get_repo`, `list_repos`, `search_repos`, `search_code`, `search_code_context`, `list_branches`, `get_branch`, `get_branch_protection`, `get_rate_limit`, `get_token_permissions`, `codespaces_list` | `create_branch`, `delete_branch` | Repository allowlist; default/protected branch checks; branch writes never target main. |
| Files and Git objects | `get_file`, `get_file_range`, `list_directory`, `list_file_commits`, `list_commits`, `get_commit`, `compare_commits`, `get_ref`, `get_tree` | `create_file`, `update_file`, `patch_file`, `batch_patch`, `move_file`, `delete_file`, `create_blob`, `blob_upload_start`, `blob_upload_append`, `blob_upload_finalize`, `create_tree`, `create_commit`, `update_ref` | Signed user/repository/task context, path allowlists, expected SHA checks, protected-ref rejection; upload sessions bind user, installation, task and repository. |
| Pull requests and issues | `list_prs`, `get_pr`, `get_pr_diff`, `list_pr_files`, `list_pr_reviews`, `list_issues`, `get_issue` | PR create/update/close/merge/review/comment; issue create/update/close/comment | Repository authorization and operation policy; merge requires explicit approval path and locked-head/CI verification. |
| Actions and runtime operations | `get_task_status`, `list_workflows`, `list_runs`, `get_run`, `list_run_jobs`, `get_job_logs`, `get_check_status`, `download_artifact`, `ci_watch`, `deploy_verify`, `log_search` | `dispatch_workflow`, `cancel_run`, `rerun_run`, `rerun_failed_jobs` | Controlled Relay workflow allowlist, owner-only dispatch, strict input schemas, HMAC correlation, task-bound claim verification. |
| Releases and tags | `list_releases`, `get_release`, `list_tags` | `create_tag`, `create_release` | Repository authorization and write-risk policy. |
| Secrets and variables | `list_secret_names`, `list_variable_names` | `set_secret`, `set_variable` | Secret/variable write-risk policy; values are never returned or logged. |
| Governance | `merge_guard` (read-only by default) | `direct_main_write`, `git_ops` | `direct_main_write` requires scoped approval credential + expected main SHA; `git_ops` is constrained to an open same-repository PR source branch. |
| V2 workspace task tool (internal; not part of the 79 GitHub MCP tools) | — | `workspace_exec` | Server-derived principal/task/repository/branch scope; `workspace:exec` capability for mutating batches; command allowlist and task-branch-only Runner; pre-execution snapshots, audit events, expected-SHA checks, and fail-closed claim/lease validation. The former internal snapshot/rollback/read-range/edit/delete tool declarations were never mounted and have been removed; snapshot records remain an executor-internal implementation detail. `direct_main_write` stays in the 79 for external callers but is not mounted to chat models (its approval credential cannot be server-injected). |

## Workspace Runner sandbox contract

`workspace_exec` is not part of the 79 GitHub MCP tools. Read-only `workspace_exec` batches that map strictly to direct read tools (for example `git branch` to `list_branches`) are served by the main Worker without dispatching the Runner; unmappable batches keep the Runner path below, with per-tool-call idempotency in the main Worker. Identical calls are folded only within one model round; there is no cross-round or cross-turn read-result cache, so a repeated command always executes again. A task-bound `workspace_exec` call registers its Runner claim in the TaskRecord Durable Object before the controlled Relay dispatches `workspace-runner.yml`. The workflow runs the allowlisted command batch as `nobody` with an explicit workspace `cwd`, Git `safe.directory`, and temporary `o+rx` traversal on workspace ancestors; the original ancestor modes are restored on exit. The executor uses process `cwd` rather than Git `-C` path re-resolution. The Runner then returns ownership to the Actions user, commits and pushes only the task branch, and collects stdout, stderr, exit code, and result metadata even on failure.

The stream-claim step accepts only the Cloudflare Access Service Token named `openmanus-runner`. The Actions secrets `RUNNER_ACCESS_CLIENT_ID` and `RUNNER_ACCESS_CLIENT_SECRET` must hold the matching token pair. A different Service Token name is rejected; write execution fails closed instead of silently running without a claim token. Secret values are never read into logs or documented here.

## Request authentication and execution paths

The public Connector remains connected directly to:

`https://my-github-mcp.tianxinyuan881.workers.dev/mcp`

Every public MCP request must pass the existing `Authorization: Bearer <MCP_DISPATCH_TOKEN>` check at the Worker HTTP boundary. Direct external Bearer requests are additionally limited by the explicit Worker-level `MCP_ALLOWED_REPOSITORIES` JSON variable in `wrangler.toml`; this scope is shared by the accepted external dispatch tokens and is not a substitute for user authorization. The configured external scope is `tianxin1300/*`: every repository whose owner is exactly `tianxin1300` is allowed, while repositories owned by any other account are rejected. Invalid or malformed scope configuration fails closed. A direct Bearer call does not need caller-supplied Gateway HMAC headers or a GitHub App user-installation binding. For direct GitHub API operations, the Worker uses its server-side `GATEWAY_GITHUB_TOKEN` secret; the token is never returned to the Connector. The existing `MCP_DISPATCH_TOKEN` remains the Connector access credential and is not repurposed as the GitHub API token.

V2 server requests perform a separate per-user GitHub App repository authorization check in `src/tools/github.mjs` before invoking the MCP Worker. The Worker-level external allowlist is only an additional maximum boundary; it does not grant a V2 user access to a repository that their own GitHub App authorization does not include.

Gateway-originated internal calls continue to use the existing signed `X-Openmanus-Context` / `X-Openmanus-Signature` path, including the Gateway-provided Installation Token, task Manifest, request correlation, SHA checks and HMAC verification. The direct Bearer path and the internal HMAC path coexist; the public Connector is not redirected to Gateway and no OAuth flow is introduced.

`dispatch_workflow` is served directly by this Worker: the repository is taken
from `repo` (or the configured default), must pass `MCP_ALLOWED_REPOSITORIES`,
`target_ref` must be `main`, and only the controlled Relay's allowlisted
workflows (`workspace-runner.yml`, `git-ops-runner.yml`, `ci.yml`) can be
dispatched. There is no external MCP bridge forwarding. Direct Bearer
`update_file` uses the generic Git Data path with expected head/blob SHA
checks and rejects main, the default branch, and protected branches.
`get_task_status` requires a signed gateway context binding the requesting
user, repository and caller task; the Worker forwards a short-lived HMAC
service context over the `GATEWAY` Service Binding to the openmanus-v2
Worker's `POST /api/internal/mcp/task-status`, and tasks outside that
user/repository scope return the same `task_not_found` as missing tasks.

Other direct Bearer GitHub operations use the Worker-held `GATEWAY_GITHUB_TOKEN`; GitHub enforces its actual permissions and the MCP returns the real API errors. Branch/file writes reject `main`, `master`, the repository default branch, and branches reported protected (including a protection-read failure); path traversal and sensitive Secrets/credential paths are rejected. `delete_branch` is restricted to this repository, reports the pre-delete Head SHA, and verifies the branch is absent after deletion.

The Worker currently declares **79 MCP tools** in its `tools/list` response. The production deployment gate compares complete `inputSchema` and `outputSchema` objects field-for-field, including `required`, `enum`, `additionalProperties`, nested properties, and schema-property presence; missing, extra, or changed fields block deployment. `get_file_range` is the bounded line-oriented read tool; `get_file` remains the full-file read tool:

| Area | Tools |
| --- | --- |
| Repository | `get_repo`, `list_repos`, `search_code`, `search_code_context`, `search_repos` |
| Branch | `list_branches`, `get_branch`, `create_branch`, `delete_branch` |
| Commit | `list_commits`, `list_file_commits`, `get_commit`, `compare_commits` |
| File | `get_file`, `get_file_range`, `create_file`, `update_file`, `patch_file`, `batch_patch`, `move_file`, `delete_file`, `list_directory` |
| Pull request | `list_prs`, `get_pr`, `get_pr_diff`, `create_pr`, `update_pr`, `close_pr`, `merge_pr`, `list_pr_files`, `list_pr_reviews`, `create_pr_review`, `add_pr_comment` |
| Issue | `list_issues`, `get_issue`, `create_issue`, `update_issue` (labels/assignees), `close_issue`, `add_issue_comment` |
| Actions and task status | `dispatch_workflow`, `get_task_status`, `list_workflows`, `list_runs`, `get_run`, `get_check_status`, `list_run_jobs`, `get_job_logs`, `cancel_run`, `rerun_run`, `rerun_failed_jobs`, `download_artifact` |
| Release and tags | `list_releases`, `get_release`, `list_tags`, `create_tag`, `create_release` |
| Secrets and variables | `list_secret_names`, `set_secret`, `list_variable_names`, `set_variable` |
| Other | `get_branch_protection`, `get_rate_limit`, `get_token_permissions`, `codespaces_list` |
| Git Data | `get_ref`, `get_tree`, `create_blob`, `blob_upload_start`, `blob_upload_append`, `blob_upload_finalize`, `create_tree`, `create_commit`, `update_ref` |
| Git operations | `git_ops` (Runner-backed `rebase`, `merge`, explicit conflict-resolution `continue`, and verified source-branch push) |
### `git_ops` safety contract

`git_ops` accepts only `{repo, pr_number, source_branch, target_branch, operation, resolutions?}`. The MCP validates that the source is the same-repository head of the named OPEN PR, that the PR base matches the target, and that the source branch is not protected. The controlled Relay admits only `.github/workflows/git-ops-runner.yml` with an exact structured input schema. The Relay job itself requires `workflow_dispatch` from the fixed repository owner (`github.actor == github.repository_owner`). The target Git Ops Runner is dispatched by that Relay using its repository-scoped `GITHUB_TOKEN`, so its actual GitHub Actions actor is `github-actions[bot]`; the Runner job therefore requires `workflow_dispatch` from exactly `github-actions[bot]`. Direct/manual dispatch by a user is rejected before any Runner step executes. The Relay signs `request_id`, `pr_number`, `source_branch`, `target_branch`, `expected_head_sha`, and a 10-minute `expires_at` with HMAC-SHA256 using the repository Actions Secret `GIT_OPS_RELAY_HMAC_SECRET`. The Runner validates this signature before checkout or any Git command, rejects missing, incorrect, tampered, expired, and out-of-window envelopes, and never logs the secret or signature. The Relay's owner check and inline fixed-repository actor validator remain the authorization boundary. The workflow rechecks PR state, repository, branch names and the locked source Head before executing fixed Git subcommands. It never accepts a shell command.

`rebase` rebases the PR head onto the target; `merge` merges the target into the PR head. A conflict is reported by exact unmerged paths and the operation is aborted without pushing. `continue` is a fresh, explicit retry: every conflicting path must be named with an `ours` or `theirs` choice; unlisted or extra paths abort. Successful operations push only to the verified PR source branch. `rebase`, `continue`, and `merge` use `--force-with-lease` locked to the old Head SHA; the merge operation still requires the remote update to be valid against that exact source revision. The remote ref and PR Head are then verified. `main` is never a source or push target. The result artifact binds request ID, operation, old/new Head, conflict files, Run ID and push result.

### New and expanded tool risk levels

| Tool | Risk | Contract |
| --- | --- | --- |
| `get_file_range` | read | Inclusive line slice, total lines/bytes, truncation and next line |
| `search_code_context` | read | Search hits with numbered context lines |
| `list_file_commits` | read | Commits touching one path |
| `get_pr_diff` | read | Unified diff, response capped at 200000 characters |
| `get_check_status` | read | Check-runs plus commit statuses, aggregated conclusion |
| `batch_patch` | write | Up to 20 files, exact unique matches, one commit/ref update |
| `move_file` | delete + write | Remove source path and add destination path in one tree commit |
| `create_tag` | write | Annotated tag to an existing commit SHA |
| `create_release` | write | Release for an existing tag |
| `update_issue` | write | Existing tool; supports labels and assignees as well as other issue fields |
| `list_secret_names` | secret (metadata read) | Names/timestamps only; never values |
| `set_secret` | secret (write) | GitHub public key + Libsodium sealed box; fail-closed |
| `list_variable_names` | read | Names/timestamps only; never values |
| `set_variable` | write | Create/update; value omitted from response |
| `download_artifact` | read | Metadata and authenticated archive URL |
| `rerun_failed_jobs` | write | Rerun failed jobs only |

`batch_patch` validates every path and unique search match before creating the final
commit. It advances the branch ref once; on validation or Git API failure before that
single ref update, the branch remains unchanged (unreferenced Git objects may remain).
No partial branch update is exposed. All write operations still rely on the existing
allowlist, token permissions, and non-default/unprotected branch policy where applicable.

`get_file_range` accepts `{repo, path, branch?, start_line, end_line}` with inclusive, 1-based line numbers. It fetches the complete raw file from GitHub, then slices on the Worker. `MCP_FILE_RANGE_MAX_LINES` configures the per-call response cap (default 200, allowed range 1–2000); when the requested interval exceeds that cap, the result sets `truncated: true` and supplies `next_start_line`. It returns `total_lines`, `total_bytes`, the actual returned line interval, and only that interval's content. Requests outside the file's line range fail with a readable error. This bounds response size, not the upstream full-file fetch.

Git Data reads and writes are restricted to repositories owned by `tianxin1300`. `create_blob` remains compatible for complete UTF-8/base64 content or up to 256 ordered chunks. For larger patches, `blob_upload_start`/`blob_upload_append`/`blob_upload_finalize` persist ordered chunks in a Durable Object session bound to the signed user, installation, task and repository, enforce a 20 MiB total limit, 32 KiB chunk limit, 8192-chunk limit and 15-minute TTL, reject out-of-order/duplicate/missing chunks, and return an idempotent Git Blob SHA (verified against the locally computed Git blob SHA) without logging content. A nonexistent upload id and an id owned by another user/installation/task/repository are indistinguishable (both `upload_not_found`). Sessions follow an `open -> finalizing -> finalized` state machine: finalize first claims the session inside the Durable Object and issues a one-time token, appends are rejected with `upload_finalizing` while the GitHub blob is created, a creation failure rolls the session back to `open` with the token, and an abandoned claim is reclaimed when its 5-minute token lease expires, recovering to `open` with a fresh 15-minute session window (the lease deadline is separate from the session TTL, so lease recovery never deletes the session). State transitions run through a per-object serial queue rather than `blockConcurrencyWhile`: the input gate already serializes storage-only stretches but opens during non-storage awaits, and the queue covers exactly this session's read-modify-write surface without blocking unrelated concurrency. Finalized metadata is retained for 24 hours for idempotent replay, then an alarm deletes it together with any residual chunks. `total_size` is the decoded byte length; chunks may be smaller than 32 KiB, UTF-8 chunks must split on code-point boundaries, and base64 chunks must each be individually padded (split on 3-byte boundaries). `create_tree` validates every path, mode, type and object SHA; `create_commit` requires a tree and one or more parent SHAs. `update_ref` accepts branch refs only, rejects `main`, `master`, the repository default branch and protected branches, and supports an optional expected-head SHA check before updating.

All generic repository operations are restricted to repositories owned by `tianxin1300`; `delete_branch` is further restricted to `tianxin1300/openmanus-gateway`. The two account-level probes, `get_rate_limit` and `get_token_permissions`, operate on the Worker-held `GATEWAY_GITHUB_TOKEN`; the latter reports `/user`, `/rate_limit`, and the target repository's `permissions` without returning the token. Registering a write tool does not grant permission: GitHub enforces the connected token's actual permissions and its HTTP status/message is surfaced on failure.

`get_token_permissions` reports the OAuth scope headers when GitHub supplies them. An absent or empty `x-oauth-scopes` header is **unknown/not exposed**, not proof that the token has no access. The repository `permissions` object is the authenticated principal's repository role (for example `admin` or `push`), not a fine-grained token permission list. The probe is read-only and deliberately does not attempt destructive writes to infer permissions; write capability is proven only by the actual GitHub API result or a controlled task-bound write.

The 79-tool contract adds contextual code search, file history, PR diff/check summaries, atomic multi-file patching, file moves, annotated tags/releases, Actions secret/variable management, artifact metadata/download links, and failed-job reruns. `set_secret` uses the repository Actions public key and Libsodium sealed boxes; it never falls back to plaintext. Secret values are not returned. `list_secret_names` and `list_variable_names` return metadata only. On the 2026-12-23 repository audit, `main` returned `protected: false`; this PR does not silently change repository settings. Enable required `main` rules separately in GitHub repository settings after agreeing the required checks and admin policy.

The source declaration is the inventory contract, not proof that a particular
production deployment is serving it. Verify the deployed Worker version and call
`tools/list` against the production endpoint after a successful Workers Build.

### Service binding scope

The `GATEWAY` Service Binding points at the `openmanus-v2` Worker and is used
only for the signed `get_task_status` lookup described above. This Worker does
not construct arbitrary public Gateway URLs, and no dispatch is forwarded to
an external bridge: `dispatch_workflow` either dispatches through the
controlled Relay from `main` or fails closed.

## Deployment verification

For each intended release, retain evidence for all four independent checks:

1. A Workers Build was created by the configured GitHub push trigger.
2. That build completed successfully.
3. Cloudflare reports a new production Worker version.
4. The deployed version's source revision equals the exact Git commit that caused
   the build (for a merge, the corresponding merge commit SHA).

A configured trigger or a successful Gateway deployment alone is not sufficient
to claim that this Worker was automatically deployed. Do not manually upload or
deploy this Worker to manufacture build evidence.
The Runner writes `STREAM_BATCHES_SENT` only for successfully delivered non-empty event batches; heartbeat/empty flushes do not count as evidence of live output.
The terminal `exec.finished` event and `workspace_exec` result expose `streamBatches` / `stream_batches`; this is the count of successfully delivered non-empty event batches, not sequence numbers or empty heartbeats.

Explicit exec enforcement: explicit command requests force a real workspace_exec call every turn; read-only results are never reused across turns.
<!-- source_sha alignment 2026-12-27 devin-output -->
<!-- source_sha alignment 2026-12-27 devin-output-2 -->
<!-- source_sha alignment 2026-12-27 devin-output-3 -->
<!-- source_sha alignment 2026-12-27 devin-output-4 -->
<!-- source_sha alignment 2026-12-27 provider-write-loop-2 -->
<!-- source_sha alignment 2026-12-27 provider-write-loop-3 -->
<!-- source_sha alignment 2026-12-27 approval-click-chain-2 -->

Write-loop self-check: POST /internal/self-check/write-loop (dispatch-token auth) relays via the GATEWAY service binding to the main Worker self-check, which runs the approved-write path on a throwaway branch and cleans up.

<!-- source_sha alignment 2026-12-28 write-loop-retest-fix -->

<!-- source_sha alignment 2026-12-28 write-loop-retest-fix-2 -->

<!-- source_sha alignment 2026-12-28 task-model-ranking -->
<!-- source_sha alignment 2026-12-28 stop-report-visibility -->
<!-- source_sha alignment 2026-12-28 write-batch-gate -->
<!-- source_sha alignment 2026-12-28 invariants -->
<!-- source_sha alignment 2026-12-28 invariants-0908 -->
<!-- source_sha alignment 2026-12-28 invariants-0908-2 -->

<!-- source_sha alignment 2026-12-28 persistent-loop-stage1 -->

<!-- source_sha alignment 2026-12-28 persistent-loop-stage2 -->

<!-- source_sha alignment 2026-12-28 persistent-loop-stage3 -->

<!-- source_sha alignment 2026-12-28 long-task-enqueue-race -->

<!-- source_sha alignment 2026-12-28 long-task-enqueue-race-2 -->

<!-- source_sha alignment 2026-12-28 long-task-enqueue-race-3 -->

<!-- source_sha alignment 2026-12-28 evidence-gate-read-summary -->

<!-- source_sha alignment 2026-12-28 long-task-poll-lease -->

<!-- source_sha alignment 2026-12-28 visibility-live-stream -->

<!-- source_sha alignment 2026-12-28 visibility-live-stream-2 -->

<!-- source_sha alignment 2026-12-28 branch-ensure-audit-card -->

<!-- source_sha alignment 2026-12-28 self-check-expected-absent -->

<!-- source_sha alignment 2026-12-28 self-check-expected-absent-2 -->

<!-- source_sha alignment 2026-12-28 git-reroute-real-model -->
