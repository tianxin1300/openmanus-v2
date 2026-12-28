import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

function extractRunnerHmacScript(workflow) {
  const step = "      - name: Verify Relay HMAC before checkout or Git commands\n";
  const stepStart = workflow.indexOf(step);
  assert.ok(stepStart >= 0, "Runner must verify Relay HMAC before checkout");
  const marker = "          python3 - <<'PY'\n";
  const start = workflow.indexOf(marker, stepStart);
  const bodyStart = start + marker.length;
  const end = workflow.indexOf("\n          PY", bodyStart);
  assert.ok(start > stepStart && end > bodyStart, "Runner HMAC verifier heredoc must close");
  return workflow.slice(bodyStart, end).split("\n").map(line => line.startsWith("          ") ? line.slice(10) : line).join("\n");
}

function runRunnerHmacVerifier(workflow, { payloadOverrides = {}, envOverrides = {} } = {}) {
  const secret = "ab".repeat(32);
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    request_id: "mcp-" + "a".repeat(48),
    pr_number: "106",
    source_branch: "fix/git-ops-runner-relay-bot-actor",
    target_branch: "main",
    expected_head_sha: "b".repeat(40),
    expires_at: String(now + 300),
    ...payloadOverrides,
  };
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(payload).sort(([a], [b]) => a.localeCompare(b))));
  const signature = createHmac("sha256", Buffer.from(secret, "hex")).update(canonical).digest("hex");
  const env = {
    GIT_OPS_RELAY_HMAC_SECRET: secret,
    REQUEST_ID: payload.request_id,
    PR_NUMBER: payload.pr_number,
    SOURCE_BRANCH: payload.source_branch,
    TARGET_BRANCH: payload.target_branch,
    EXPECTED_HEAD_SHA: payload.expected_head_sha,
    EXPIRES_AT: payload.expires_at,
    SIGNATURE: signature,
    ...envOverrides,
  };
  try {
    execFileSync("python3", ["-c", extractRunnerHmacScript(workflow)], { encoding: "utf8", env: { ...process.env, ...env } });
    return { ok: true, output: "" };
  } catch (error) {
    return { ok: false, output: String(error.stderr || "") };
  }
}

function extractRelayPython(relay) {
  const marker = "          python3 - <<'PY'\n";
  const start = relay.indexOf(marker);
  assert.ok(start >= 0, "Relay must contain its inline Python validator");
  const bodyStart = start + marker.length;
  const end = relay.indexOf("\n          PY", bodyStart);
  assert.ok(end > bodyStart, "Relay Python heredoc must close");
  return relay.slice(bodyStart, end).split("\n").map((line) => line.startsWith("          ") ? line.slice(10) : line).join("\n");
}

function runRelayValidator(relay, inputs, overrides = {}) {
  const script = extractRelayPython(relay);
  const env = {
    CURRENT_REPOSITORY: "tianxin1300/openmanus-v2",
    TRIGGER_ACTOR: "tianxin1300",
    TARGET_WORKFLOW: "workspace-runner.yml",
    TARGET_REF: "main",
    TARGET_INPUTS: JSON.stringify(inputs),
    REQUEST_ID: "mcp-" + "a".repeat(48),
    CURRENT_RUN_ID: "999999",
    GITHUB_TOKEN: "fixture-token",
    ...overrides,
  };
  const bootstrap = `
import json, urllib.request
captured_dispatch = []
class FakeResponse:
    def __init__(self, status, payload): self.status, self.payload = status, payload
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self): return json.dumps(self.payload).encode()
def fake_urlopen(request, timeout=20):
    url = request.full_url
    method = getattr(request, "method", "GET")
    if method == "POST" and url.endswith("/actions/workflows/workspace-runner.yml/dispatches"):
        captured_dispatch.append(json.loads(request.data or b"{}"))
        return FakeResponse(204, {})
    if url.endswith("/actions/workflows/workspace-runner.yml/runs?event=workflow_dispatch&per_page=100"):
        return FakeResponse(200, {"workflow_runs":[]})
    if url.endswith("/git/ref/heads/main"):
        return FakeResponse(200, {"object":{"sha":"a"*40}})
    if url.endswith("/actions/workflows/workspace-runner.yml"):
        return FakeResponse(200, {"state":"active","path":".github/workflows/workspace-runner.yml"})
    raise AssertionError("unexpected relay API URL: " + url)
urllib.request.urlopen = fake_urlopen
exec(${JSON.stringify(script)})
print("captured_dispatch=" + json.dumps(captured_dispatch))
`;

  try {
    const stdout = execFileSync("python3", ["-c", bootstrap], { encoding: "utf8", env: { ...process.env, ...env } });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    return { ok: false, stdout: String(error.stdout || ""), stderr: String(error.stderr || "") };
  }
}

function validWorkspaceInputs(overrides = {}) {
  return {
    repo: "tianxin1300/openmanus-v2",
    branch: "code/task-ws-1",
    task_id: "task-12345678-1234-4123-8123-123456789abc",
    tool_call_id: "tc-contract-1",
    commands_json: JSON.stringify([{ ok: true, command: "git status", binary: "git", args: ["status"] }]),
    timeout_sec: "60",
    snapshot_sha: "a".repeat(40),
    request_id: "mcp-" + "a".repeat(48),
    read_only: "true",
    claim_id: "claim-contract-1",
    tenant_key: "tenant-contract-1",
    ...overrides,
  };
}

test("V2 dispatch relay is limited to workflow_dispatch by repository owner and minimum token scopes", async () => {
  const relay = await read("../../.github/workflows/controlled-workflow-dispatch-relay.yml");
  assert.match(relay, /^name: controlled-workflow-dispatch-relay/m);
  assert.match(relay, /github\.event_name == 'workflow_dispatch' && github\.actor == github\.repository_owner/);
  assert.match(relay, /actor != repo\.split\("\/", 1\)\[0\]/);
  assert.doesNotMatch(relay, /openmanus-gateway-app\[bot\]/);
  assert.match(relay, /actions: write/);
  assert.match(relay, /contents: read/);
  assert.doesNotMatch(relay, /^\s+contents: write$/m);
  assert.doesNotMatch(relay, /^\s+issue_comment:/m);
  assert.match(relay, /mcp-\[0-9a-f\]\{48\}/);
  assert.match(relay, /workspace-runner\.yml/);
  assert.match(relay, /git-ops-runner\.yml/);
  assert.match(relay, /relay_git_ops_input_schema_invalid/);
  assert.match(relay, /relay_git_ops_source_branch_denied/);
  assert.match(relay, /relay_git_ops_resolution_invalid/);
  assert.match(relay, /ci\.yml/);
  assert.match(relay, /relay_workspace_runner_input_schema_invalid/);
  assert.match(relay, /relay_workspace_branch_scope_denied/);
  assert.match(relay, /relay_workspace_main_write_denied/);
  assert.match(relay, /relay_workspace_main_patch_denied/);
  assert.match(relay, /relay_duplicate_request_id/);
});

test("Relay signs the exact Git Ops request envelope with a short-lived HMAC", async () => {
  const relay = await read("../../.github/workflows/controlled-workflow-dispatch-relay.yml");
  assert.ok(relay.includes("GIT_OPS_RELAY_HMAC_SECRET: ${{ secrets.GIT_OPS_RELAY_HMAC_SECRET }}"));
  assert.ok(relay.includes("hmac.new(secret, canonical, hashlib.sha256).hexdigest()"));
  for (const field of ["request_id", "pr_number", "source_branch", "target_branch", "expected_head_sha", "expires_at"]) {
    assert.ok(relay.includes('"' + field + '"'));
  }
  assert.ok(relay.includes("int(time.time()) + 600"));
});

test("Runner verifies Relay HMAC before checkout and every Git command", async () => {
  const workflow = await read("../../.github/workflows/git-ops-runner.yml");
  const verifyAt = workflow.indexOf("Verify Relay HMAC before checkout or Git commands");
  const checkoutAt = workflow.indexOf("Checkout trusted Runner source on main");
  const gitAt = workflow.indexOf("git fetch --no-tags origin");
  assert.ok(verifyAt >= 0 && verifyAt < checkoutAt && checkoutAt < gitAt);
  assert.match(workflow, /expires_at:/);
  assert.match(workflow, /signature:/);
  assert.equal(runRunnerHmacVerifier(workflow).ok, true);
});

test("Runner rejects a missing Relay signature before Git can run", async () => {
  const workflow = await read("../../.github/workflows/git-ops-runner.yml");
  const result = runRunnerHmacVerifier(workflow, { envOverrides: { SIGNATURE: "" } });
  assert.equal(result.ok, false);
  assert.match(result.output, /git_ops_relay_signature_missing_or_invalid/);
});

test("Runner rejects an incorrect Relay signature before Git can run", async () => {
  const workflow = await read("../../.github/workflows/git-ops-runner.yml");
  const result = runRunnerHmacVerifier(workflow, { envOverrides: { SIGNATURE: "0".repeat(64) } });
  assert.equal(result.ok, false);
  assert.match(result.output, /git_ops_relay_signature_mismatch/);
});

test("Runner rejects a source branch changed after Relay signing before Git can run", async () => {
  const workflow = await read("../../.github/workflows/git-ops-runner.yml");
  const result = runRunnerHmacVerifier(workflow, { envOverrides: { SOURCE_BRANCH: "code/tampered-branch" } });
  assert.equal(result.ok, false);
  assert.match(result.output, /git_ops_relay_signature_mismatch/);
});

test("Runner rejects an expired but otherwise correctly signed Relay envelope before Git can run", async () => {
  const workflow = await read("../../.github/workflows/git-ops-runner.yml");
  const result = runRunnerHmacVerifier(workflow, { payloadOverrides: { expires_at: String(Math.floor(Date.now() / 1000) - 1) } });
  assert.equal(result.ok, false);
  assert.match(result.output, /git_ops_relay_signature_expired_or_out_of_window/);
});

test("Relay workspace-runner schema accepts executor fields and rejects drift", async () => {
  const relay = await read("../../.github/workflows/controlled-workflow-dispatch-relay.yml");
  const executor = await read("../../src/workspace/runner-dispatch.mjs");
  assert.match(executor, /read_only: payload\.readOnly \? "true" : "false"/);
  assert.match(executor, /claim_id: payload\.claimId/);
  assert.match(executor, /tenant_key: payload\.tenantKey/);
  const patchSha = "c".repeat(40);
  const valid = runRelayValidator(relay, validWorkspaceInputs({ patch_blob_sha: patchSha }));
  assert.equal(valid.ok, true, valid.stderr);
  assert.match(valid.stdout, /target_dispatch_accepted=true/);
  assert.match(valid.stdout, new RegExp(patchSha));
  assert.match(valid.stdout, /captured_dispatch=/);
  const invalidSha = runRelayValidator(relay, validWorkspaceInputs({ patch_blob_sha: "not-a-sha" }));
  assert.match(invalidSha.stderr, /relay_workspace_patch_blob_sha_invalid/);
  const unknown = runRelayValidator(relay, validWorkspaceInputs({ unexpected_field: "must-not-pass" }));
  assert.match(unknown.stderr, /relay_workspace_runner_input_schema_invalid/);
  const missing = validWorkspaceInputs();
  delete missing.claim_id;
  assert.match(runRelayValidator(relay, missing).stderr, /relay_workspace_runner_input_schema_invalid/);
  assert.match(runRelayValidator(relay, validWorkspaceInputs({ read_only: "yes" })).stderr, /relay_workspace_read_only_invalid/);
  assert.match(runRelayValidator(relay, validWorkspaceInputs({ claim_id: "bad claim!" })).stderr, /relay_workspace_claim_id_invalid/);
  assert.match(runRelayValidator(relay, validWorkspaceInputs({ tenant_key: "" })).stderr, /relay_workspace_tenant_key_invalid/);
  assert.match(runRelayValidator(relay, validWorkspaceInputs({ request_id: "mcp-" + "b".repeat(48) })).stderr, /relay_target_request_id_mismatch/);
  assert.match(runRelayValidator(relay, validWorkspaceInputs(), { TRIGGER_ACTOR: "someone-else" }).stderr, /relay_actor_not_authorized/);
});

test("Relay embedded Python validator has valid syntax", async () => {
  const relay = await read("../../.github/workflows/controlled-workflow-dispatch-relay.yml");
  const script = extractRelayPython(relay);
  execFileSync("python3", ["-c", "import sys; compile(sys.stdin.read(), '<controlled-relay>', 'exec')"], { input: script });
});

test("MCP relay source validation matches V2 contract and rejects the frozen comment relay", async () => {
  const worker = await read("../../integrations/my-github-mcp/worker.js");
  const start = worker.indexOf("function relaySourceContractValid(source) {");
  const end = worker.indexOf("\nfunction gitOpsRunnerBotContractReserved", start);
  assert.ok(start >= 0 && end > start);
  const contract = worker.slice(start, end);
  assert.match(contract, /repository_owner/);
  assert.match(contract, /actor != repo/);
  assert.doesNotMatch(contract, /github\.actor\s*==\s*['"]openmanus-gateway-app/);
  assert.ok(contract.includes(String.raw`workspace-runner\.yml`));
  assert.ok(contract.includes(String.raw`git-ops-runner\.yml`));
  assert.ok(contract.includes("relay_git_ops_input_schema_invalid"));
  assert.ok(contract.includes(String.raw`ci\.yml`));
  assert.ok(contract.includes(String.raw`contents:\s*read`));
  assert.match(contract, /issue_comment/);
  assert.match(contract, /GIT_OPS_RELAY_HMAC_SECRET/);
  assert.match(contract, /hmac/);
  assert.match(contract, /expires_at/);
  assert.match(contract, /signature/);
  assert.ok(worker.includes("gitOpsRunnerBotContractReserved"));
  assert.ok(worker.includes("github-actions[bot]"));
  assert.ok(worker.includes("request_id_mismatch"));
  assert.ok(worker.includes("invalid_request_id"));
  const directStart = worker.indexOf("async function directBearerContext");
  const directEnd = worker.indexOf("\nasync function prepareDirectBearerContext", directStart);
  assert.ok(directStart >= 0 && directEnd > directStart);
  assert.match(worker.slice(directStart, directEnd), /outerRequestId && innerRequestId && outerRequestId !== innerRequestId/);
});

test("target workflows expose request_id correlation required by the controlled relay", async () => {
  const [runner, ci, executor] = await Promise.all([
    read("../../.github/workflows/workspace-runner.yml"),
    read("../../.github/workflows/ci.yml"),
    read("../../src/workspace/runner-dispatch.mjs"),
  ]);
  assert.match(runner, /request_id:/);
  assert.match(runner, /run-name: Workspace Exec .*inputs\.request_id/);
  assert.match(runner, /REQUEST_ID: \$\{\{ inputs\.request_id \}\}/);
  assert.match(ci, /request_id:/);
  assert.match(ci, /inputs\.request_id/);
  assert.match(executor, /taskRecordStub\(env, task\.userId, payload\.repo, payload\.taskId\)/);
  assert.match(executor, /workspace-exec\/read/);
  assert.doesNotMatch(executor, /callGithubMcpTool\(env, "list_runs"/);
});


test("Git Ops Runner executes trusted main code in an isolated PR worktree", async () => {
  const [workflow, relay, runnerScript, worker] = await Promise.all([
    read("../../.github/workflows/git-ops-runner.yml"),
    read("../../.github/workflows/controlled-workflow-dispatch-relay.yml"),
    read("../../integrations/my-github-mcp/git-ops-runner.mjs"),
    read("../../integrations/my-github-mcp/worker.js")
  ]);
  assert.ok(workflow.includes("request_id:"));
  assert.ok(relay.includes("github.actor == github.repository_owner"));
  assert.ok(workflow.includes("github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]'"));
  assert.doesNotMatch(workflow, /openmanus-gateway-app\[bot\]/);
  assert.ok(workflow.includes("run-name: Git Ops"));
  assert.ok(workflow.includes('test "$GITHUB_REF" = "refs/heads/main"'));
  assert.ok(workflow.includes("Checkout trusted Runner source on main"));
  assert.ok(workflow.includes("git worktree add -b"));
  assert.ok(workflow.includes("persist-credentials: false"));
  assert.ok(workflow.includes("git-ops-result-"));
  assert.ok(runnerScript.includes('new Set(["rebase", "merge", "continue"])'));
  assert.ok(runnerScript.includes("source_pull_request_not_open"));
  assert.ok(runnerScript.includes('git(cwd, ["rebase", "--abort"])'));
  assert.ok(runnerScript.includes("--force-with-lease=refs/heads/"));
  assert.ok(runnerScript.includes('const pushArgs = ["push", "--force-with-lease=refs/heads/"'));
  assert.ok(worker.includes("function gitOpsRunnerContractValid"));
  assert.ok(worker.includes("downloadGitOpsArtifact"));
  assert.ok(worker.includes("validateGitOpsArtifact"));
  assert.ok(worker.includes("gitOpsArtifactValid"));
  assert.ok(worker.includes('repositoryFileSource(token, repo, "integrations/my-github-mcp/git-ops-evidence.mjs")'));
  assert.ok(worker.includes("evidenceChecks"));
  assert.ok(worker.includes("gitOpsRunnerBotContractReserved(source)"));
});

test("Workspace Runner accepts bounded Git blob patches and retains complete command logs", async () => {
  const [runner, relay, worker] = await Promise.all([
    read("../../.github/workflows/workspace-runner.yml"),
    read("../../.github/workflows/controlled-workflow-dispatch-relay.yml"),
    read("../../integrations/my-github-mcp/worker.js")
  ]);
  assert.match(runner, /patch_blob_sha:/);
  assert.match(runner, /patch_blob_download_failed_http_/);
  const patchVerifier = await read("../../scripts/runner-verify-patch-blob.sh");
  assert.match(patchVerifier, /patch_blob_size_out_of_range/);
  assert.match(patchVerifier, /git hash-object/);
  assert.match(runner, /PATCH_FILE="\$RUNNER_TEMP\/patch\.diff"/);
  const sandboxExecutor = await read("../../scripts/runner-execute-sandbox.mjs");
  assert.match(sandboxExecutor, /git apply --check \[verified patch blob\]/);
  assert.match(sandboxExecutor, /args: \["apply", patchPath\]/);
  assert.match(runner, /cd "\$WORKSPACE_DIR"/);
  assert.match(runner, /GIT_CONFIG_KEY_0=safe\.directory/);
  assert.match(runner, /WORKSPACE_DIR=\$GITHUB_WORKSPACE/);
  assert.match(runner, /PATCH_FILE="\$PATCH_FILE" PATCH_EXPECTED_SIZE="\$SIZE" bash "\$RUNNER_TEMP\/trusted-runner-scripts\/runner-verify-patch-blob\.sh"/);
  const logPolicy = await read("../../scripts/runner-log-policy.mjs");
  assert.match(logPolicy, /MAX_LOG_FILE_BYTES/);
  assert.match(logPolicy, /MAX_TOTAL_LOG_BYTES/);
  assert.match(logPolicy, /redactLogText/);
  assert.match(logPolicy, /appendBoundedLog\(budget, filePath, chunk\)/);
  assert.match(runner, /Final sanitize and validate execution artifacts/);
  assert.ok(runner.indexOf("Final sanitize and validate execution artifacts") < runner.indexOf("Build and verify execution log manifest"));
  assert.match(runner, /steps\.sanitize_artifacts\.outcome == 'success'/);
  assert.match(runner, /id: build_log_manifest/);
  assert.match(runner, /steps\.build_log_manifest\.outcome == 'success'/);
  assert.match(runner, /Build and verify execution log manifest/);
  assert.match(runner, /Upload complete execution log artifact/);
  assert.match(relay, /relay_workspace_patch_blob_sha_invalid/);
  assert.match(relay, /inputs\.get\("patch_blob_sha", ""\)/);
  assert.match(worker, /repository_tree_read_failed/);
  assert.match(worker, /repository_blob_read_failed/);
  assert.match(worker, /artifact_archive_download_failed_http_/);
  assert.match(worker, /total_pages:totalPages/);
  assert.match(worker, /page_size:pageSize/);
  const integrationTests = await read("../../integrations/my-github-mcp/tests/tools.test.mjs");
  assert.match(integrationTests, /validates the Runner manifest and reads complete logs by page/);
  assert.match(logPolicy, /appendBoundedLog/);
  assert.match(logPolicy, /sanitizeRunnerArtifacts/);
  assert.match(worker, /TRUSTED_WORKFLOW_BLOB_SHA/);
  assert.match(worker, /controlled-workflow-dispatch-relay\.yml/);
  assert.match(worker, /workspace-runner\.yml/);
  assert.match(worker, /trusted_workflow_anchor_mismatch/);
  assert.match(integrationTests, /total_pages, 2/);
});

test("Workspace Runner writes stdout, stderr, and execution evidence outside the checkout", async () => {
  const runner = await read("../../.github/workflows/workspace-runner.yml");
  assert.match(runner, /RUNNER_TEMP\/workspace-exec-result/);
  assert.match(runner, /Emit command output to runner logs/);
  assert.match(runner, /STDOUT:/);
  assert.match(runner, /STDERR:/);
  assert.match(runner, /AFTER_SHA=/);
  assert.match(runner, /CHANGED_PATHS=/);
  assert.match(runner, /persist-credentials: false/);
  assert.match(runner, /sudo -u nobody/);
});