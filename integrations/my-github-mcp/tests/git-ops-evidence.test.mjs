import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateGitOpsArtifact } from "../git-ops-evidence.mjs";

const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const TARGET_HEAD = "c".repeat(40);
const requestId = "mcp-" + "d".repeat(48);
const inputs = { operation: "merge", source_branch: "feature/git-ops", target_branch: "main", pr_number: 17, expected_head_sha: HEAD };
const artifact = () => ({ request_id: requestId, repository: "tianxin1300/openmanus-v2", operation: "merge", source_branch: inputs.source_branch, target_branch: inputs.target_branch, pr_number: 17, old_head: HEAD, target_head: TARGET_HEAD, new_head: NEW_HEAD, conflict_files: [], resolved_paths: [], run_id: 502, push_result: "pushed_and_verified", status: "success" });
const valid = value => validateGitOpsArtifact({ artifact: value, requestId, repo: "tianxin1300/openmanus-v2", inputs, targetRunId: 502, remoteHead: NEW_HEAD, prHead: NEW_HEAD, prState: "open", prHeadRef: inputs.source_branch, prBaseRef: inputs.target_branch });

test("git ops evidence accepts only a matching completed Run and operation envelope", () => { assert.equal(valid(artifact()), true); });
test("git ops evidence rejects a forged Run ID", () => { assert.equal(valid({ ...artifact(), run_id: 999 }), false); });
test("git ops evidence rejects an old Head mismatch", () => { assert.equal(valid({ ...artifact(), old_head: "e".repeat(40) }), false); });
test("git ops evidence rejects a different PR number", () => { assert.equal(valid({ ...artifact(), pr_number: 18 }), false); });
test("git ops evidence rejects an operation mismatch", () => { assert.equal(valid({ ...artifact(), operation: "rebase" }), false); });
test("git ops evidence rejects a forged push result", () => { assert.equal(valid({ ...artifact(), push_result: "not_attempted" }), false); assert.equal(valid({ ...artifact(), push_result: "pushed_and_verified_but_not" }), false); });
test("git ops evidence rejects a claimed push when the remote ref or PR head did not move", () => { const value = artifact(); assert.equal(validateGitOpsArtifact({ artifact: value, requestId, repo: "tianxin1300/openmanus-v2", inputs, targetRunId: 502, remoteHead: HEAD, prHead: HEAD, prState: "open", prHeadRef: inputs.source_branch, prBaseRef: inputs.target_branch }), false); });
test("git ops evidence rejects closed PRs and mismatched live PR heads", () => { const value = artifact(); const base = { artifact: value, requestId, repo: "tianxin1300/openmanus-v2", inputs, targetRunId: 502, remoteHead: NEW_HEAD, prHead: NEW_HEAD, prHeadRef: inputs.source_branch, prBaseRef: inputs.target_branch }; assert.equal(validateGitOpsArtifact({ ...base, prState: "closed" }), false); assert.equal(validateGitOpsArtifact({ ...base, prState: "open", prHead: HEAD }), false); });
test("git ops Runner accepts only workflow_dispatch from the Relay GitHub Actions bot", () => { const workflow = readFileSync(new URL("../../../.github/workflows/git-ops-runner.yml", import.meta.url), "utf8"); assert.ok(workflow.includes("if: github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]'")); assert.equal(workflow.includes("github.actor == github.repository_owner"), false); assert.equal(workflow.includes("openmanus-gateway-app[bot]"), false); });
test("Relay ingress remains owner-only while target Runner is Relay-bot-only", () => { const relay = readFileSync(new URL("../../../.github/workflows/controlled-workflow-dispatch-relay.yml", import.meta.url), "utf8"); const runner = readFileSync(new URL("../../../.github/workflows/git-ops-runner.yml", import.meta.url), "utf8"); assert.ok(relay.includes("github.actor == github.repository_owner")); assert.ok(runner.includes("github.actor == 'github-actions[bot]'")); });
