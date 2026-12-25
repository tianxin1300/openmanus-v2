import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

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
  assert.match(relay, /relay_duplicate_request_id/);
});

test("Relay embedded Python validator has valid syntax", async () => {
  const relay = await read("../../.github/workflows/controlled-workflow-dispatch-relay.yml");
  const marker = "          python3 - <<'PY'\n";
  const start = relay.indexOf(marker);
  assert.ok(start >= 0, "Relay must contain its inline Python validator");
  const bodyStart = start + marker.length;
  const end = relay.indexOf("\n          PY", bodyStart);
  assert.ok(end > bodyStart, "Relay Python heredoc must close");
  const script = relay.slice(bodyStart, end).split("\n").map((line) => line.startsWith("          ") ? line.slice(10) : line).join("\n");
  execFileSync("python3", ["-c", "import sys; compile(sys.stdin.read(), '<controlled-relay>', 'exec')"], { input: script });
});

test("MCP relay source validation matches V2 contract and rejects the frozen comment relay", async () => {
  const worker = await read("../../integrations/my-github-mcp/worker.js");
  const start = worker.indexOf("function relaySourceContractValid(source) {");
  const end = worker.indexOf("\nfunction workbenchSourceContractValid", start);
  assert.ok(start >= 0 && end > start);
  const contract = worker.slice(start, end);
  assert.match(contract, /repository_owner/);
  assert.match(contract, /actor != repo/);
  assert.doesNotMatch(contract, /openmanus-gateway-app/);
  assert.ok(contract.includes(String.raw`workspace-runner\.yml`));
  assert.ok(contract.includes(String.raw`git-ops-runner\.yml`));
  assert.ok(contract.includes("relay_git_ops_input_schema_invalid"));
  assert.ok(contract.includes(String.raw`ci\.yml`));
  assert.ok(contract.includes(String.raw`contents:\s*read`));
  assert.match(contract, /issue_comment/);
});

test("target workflows expose request_id correlation required by the controlled relay", async () => {
  const [runner, ci, executor] = await Promise.all([
    read("../../.github/workflows/workspace-runner.yml"),
    read("../../.github/workflows/ci.yml"),
    read("../../src/workspace/executor.mjs"),
  ]);
  assert.match(runner, /request_id:/);
  assert.match(runner, /run-name: Workspace Exec .*inputs\.request_id/);
  assert.match(runner, /REQUEST_ID: \$\{\{ inputs\.request_id \}\}/);
  assert.match(ci, /request_id:/);
  assert.match(ci, /inputs\.request_id/);
  assert.match(executor, /String\(item\.display_title \|\| ""\)\.includes\(runName\)/);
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
