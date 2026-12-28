import test from "node:test";
import assert from "node:assert/strict";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, updateTaskRecord, appendTaskEvents, taskRecordStub, runnerClaimPointerKey } from "../../src/workflow/task-store.mjs";
import { verifyClaimBatch, acceptClaim, registerClaim, closeClaim, taskChangeEvents, sha256Hex, STREAM_TOKEN_TTL_MS, CLAIM_WINDOW_MS } from "../../src/workflow/task-events.mjs";
import { registerRunnerClaim, closeRunnerClaim, handleRunnerClaim, handleRunnerEvents, runMatchesClaim, runnerTenantKey } from "../../src/workspace/runner-stream.mjs";
import { executeWorkspaceTool } from "../../src/workspace/executor.mjs";
import { createExecutionEnvelope } from "../../src/contracts/v1/execution-context.mjs";
import { streamTaskEvents } from "../../src/orchestrator/task-stream.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

const REPO = "tianxin1300/openmanus-v2";
const RUNNER = { actorType: "service", userId: "service:openmanus-runner", serviceTokenName: "openmanus-runner" };
const USER = { tenantId: "user-1", userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };

function memoryStorage() {
  const values = new Map();
  return {
    values,
    async get(name) { return values.has(name) ? structuredClone(values.get(name)) : undefined; },
    async put(name, value) { values.set(name, structuredClone(value)); },
    async delete(name) { values.delete(name); },
    async setAlarm() {}, async deleteAlarm() {},
  };
}

function makeEnv({ run } = {}) {
  const envRef = { env: null };
  const objects = new Map();
  const TASKS = {
    idFromName: (key) => key,
    get(key) {
      if (!objects.has(key)) objects.set(key, new TaskRecord({ storage: memoryStorage() }, null));
      const record = objects.get(key);
      record.env = envRef.env;
      return { fetch: (input, init) => record.fetch(input instanceof Request ? input : new Request(input, init)) };
    },
  };
  const calls = [];
  const MY_GITHUB_MCP = {
    async fetch(request) {
      const rpc = await request.json();
      calls.push(rpc.params);
      const data = rpc.params.name === "get_run" ? run : rpc.params.name === "get_branch" ? { name: "code/tail", commit: { sha: "a".repeat(40) } } : {};
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(data) }] } });
    },
  };
  envRef.env = {
    ...githubAppTestBindings([REPO]), TASKS, MY_GITHUB_MCP, MCP_DISPATCH_TOKEN: "test-dispatch-token",
    RUNNER_ACCESS_SERVICE_NAME: "openmanus-runner",
  };
  return { env: envRef.env, calls, objects };
}

function baseTask(taskId = "task-stream-0001") {
  return { taskId, userId: "user-1", repo: REPO, branch: "code/demo", status: "RECEIVED", version: 1, createdAt: new Date(Date.now() - 1000).toISOString(), steps: [], messages: [] };
}

async function readEvents(env, task, after = 0) {
  return (await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task.internal/events?after=" + after)).json();
}

function claimRequest(body, token) {
  const payload = { branch: "code/demo", ...body };
  return new Request("https://worker.test/api/runner/x", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(payload) });
}

test("TaskRecord persists status, CI and deploy changes as ordered events with replay cursor", async () => {
  const { env } = makeEnv();
  const task = baseTask();
  await createTaskRecord(env, task);
  await updateTaskRecord(env, task, "CONTEXT_BOUND", { steps: [{ id: "plan", title: "Plan", status: "in_progress" }] });
  await updateTaskRecord(env, task, null, { ci: { status: "pending" } });
  await updateTaskRecord(env, task, null, { ci: { status: "completed", conclusion: "success" }, deployStatus: "pending" });
  const all = await readEvents(env, task);
  assert.deepEqual(all.events.map((e) => e.type), ["status", "step", "ci", "ci", "deploy"]);
  assert.deepEqual(all.events.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.equal(all.events[0].data.to, "CONTEXT_BOUND");
  assert.ok(Number.isFinite(all.events[0].data.durationMs));
  const tail = await readEvents(env, task, 3);
  assert.deepEqual(tail.events.map((e) => e.seq), [4, 5]);
});

test("chat event streams stay open only while the current turn is pending", async () => {
  const { streamFinished } = await import("../../src/workflow/task-events.mjs");
  assert.equal(streamFinished({ status: "CHAT", chatTurn: { state: "planning" } }), false);
  assert.equal(streamFinished({ status: "CHAT", chatTurn: { state: "done" } }), true);
  assert.equal(streamFinished({ status: "CHAT", chatTurn: { state: "failed" } }), true);
});

test("taskChangeEvents ignores unchanged state", () => {
  const task = { status: "EXECUTING", ci: { status: "pending" }, deployStatus: "pending", steps: [{ id: "a", status: "completed" }] };
  assert.deepEqual(taskChangeEvents(task, structuredClone(task)), []);
});

test("SSE stream backfills after Last-Event-ID, pushes live events and ends on terminal state", async () => {
  const { env } = makeEnv();
  const task = baseTask("task-stream-0002");
  await createTaskRecord(env, task);
  await appendTaskEvents(env, task, [{ type: "exec.started", data: { toolCallId: "tc-1" } }, { type: "output", data: { toolCallId: "tc-1", lines: ["one"] } }]);
  const url = new URL("https://worker.test/api/tasks/" + task.taskId + "/events?repo=" + encodeURIComponent(REPO));
  const response = await streamTaskEvents(task.taskId, new Request(url, { headers: { "last-event-id": "1" } }), url, env, USER);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("id: 2")) text += decoder.decode((await reader.read()).value);
  assert.doesNotMatch(text, /id: 1\n/);
  await appendTaskEvents(env, task, [{ type: "output", data: { toolCallId: "tc-1", lines: ["two"] } }]);
  while (!text.includes("id: 3")) text += decoder.decode((await reader.read()).value);
  assert.match(text, /"lines":\["two"\]/);
  await updateTaskRecord(env, task, "CANCELLED", {});
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value);
  assert.match(text, /event: end/);
});

test("SSE route rejects a task owned by another user", async () => {
  const { env } = makeEnv();
  const task = baseTask("task-stream-0003");
  await createTaskRecord(env, task);
  const url = new URL("https://worker.test/api/tasks/" + task.taskId + "/events?repo=" + encodeURIComponent(REPO));
  const response = await streamTaskEvents(task.taskId, new Request(url), url, env, { tenantId: "user-2", userId: "user-2", actorId: "user-2", actorType: "user", authnMethod: "cloudflare-access" });
  assert.equal(response.status, 404);
});

test("claim window, single use and token expiry are enforced by TaskRecord claim state", async () => {
  const storage = memoryStorage();
  const now = Date.now();
  await registerClaim(storage, { toolCallId: "tc-9" }, now);
  const late = await acceptClaim(storage, { toolCallId: "tc-9", runId: 1, runCreatedAt: new Date(now).toISOString(), tokenHash: "h" }, now + CLAIM_WINDOW_MS + 1);
  assert.equal(late.status, 410);
  const stale = await acceptClaim(storage, { toolCallId: "tc-9", runId: 1, runCreatedAt: new Date(now - 60000).toISOString(), tokenHash: "h" }, now);
  assert.equal(stale.status, 409);
  const ok = await acceptClaim(storage, { toolCallId: "tc-9", runId: 1, runCreatedAt: new Date(now).toISOString(), tokenHash: "h" }, now + 1000);
  assert.equal(ok.status, 200);
  assert.equal(Date.parse(ok.expiresAt), now + 1000 + STREAM_TOKEN_TTL_MS);
  const retry = await acceptClaim(storage, { toolCallId: "tc-9", runId: 1, runCreatedAt: new Date(now).toISOString(), tokenHash: "h" }, now + 2000);
  assert.equal(retry.status, 200);
  assert.equal(retry.alreadyClaimed, true);
  assert.equal((await acceptClaim(storage, { toolCallId: "tc-9", runId: 2, runCreatedAt: new Date(now).toISOString(), tokenHash: "h2" }, now + 2000)).status, 409);
  assert.equal((await verifyClaimBatch(storage, { toolCallId: "tc-9", tokenHash: "x", seq: 1 }, now + 2000)).status, 401);
  assert.equal((await verifyClaimBatch(storage, { toolCallId: "tc-9", tokenHash: "h", seq: 1 }, now + 1000 + STREAM_TOKEN_TTL_MS + 1)).status, 410);
});

test("runMatchesClaim requires the dispatched workspace runner run", () => {
  const run = { id: 77, path: ".github/workflows/workspace-runner.yml", event: "workflow_dispatch", head_branch: "main", status: "in_progress", run_attempt: 1, display_title: "Workspace Exec tc-1 · mcp-abc", repository: { full_name: REPO } };
  const claim = { runId: 77, repo: REPO, toolCallId: "tc-1" };
  assert.equal(runMatchesClaim(run, claim), true);
  assert.equal(runMatchesClaim({ ...run, display_title: "Workspace Exec tc-10 · mcp-abc" }, claim), false);
  assert.equal(runMatchesClaim({ ...run, path: ".github/workflows/ci.yml" }, claim), false);
  assert.equal(runMatchesClaim({ ...run, path: ".github/workflows/workspace-runner.yml.evil" }, claim), false);
  assert.equal(runMatchesClaim({ ...run, path: "" }, claim), false);
  assert.equal(runMatchesClaim({ ...run, path: undefined }, claim), false);
  assert.equal(runMatchesClaim({ ...run, repository: undefined }, claim), false);
  assert.equal(runMatchesClaim({ ...run, repository: { full_name: "" } }, claim), false);
  assert.equal(runMatchesClaim({ ...run, repository: { full_name: "other/repo" } }, claim), false);
  assert.equal(runMatchesClaim({ ...run, run_attempt: undefined }, claim), false);
  assert.equal(runMatchesClaim({ ...run, status: "completed" }, claim), false);
  assert.equal(runMatchesClaim({ ...run, run_attempt: 2 }, claim), false);
  assert.equal(runMatchesClaim({ ...run, event: "push" }, claim), false);
});

test("Runner claim denial returns only non-secret service-principal diagnostics", async () => {
  const { env } = makeEnv();
  const task = baseTask("task-runner-diagnostic");
  await createTaskRecord(env, task);
  const response = await handleRunnerClaim(claimRequest({ repo: REPO, task_id: task.taskId, tool_call_id: "tc-diagnostic", claim_id: "a".repeat(32), tenant_key: "b".repeat(64), run_id: 4242, run_attempt: 1 }), env, USER);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "runner_principal_required", principalType: "user", serviceNameMatchesExpected: false, serviceClientIdMatchesExpected: false, expectedServiceTokenName: "openmanus-runner", message: "Runner 服务身份校验未通过，这次上报已拒绝；请检查 Runner 服务令牌配置后重试。" });
});

test("Runner Claim accepts only the configured Access service-token client ID", async () => {
  const run = { id: 4242, path: ".github/workflows/workspace-runner.yml", event: "workflow_dispatch", head_branch: "main", status: "in_progress", run_attempt: 1, display_title: "Workspace Exec tc-client-id · mcp-0", created_at: new Date().toISOString(), html_url: "https://github.com/acme-org/test-repo/actions/runs/4242", repository: { full_name: REPO } };
  const { env } = makeEnv({ run });
  env.RUNNER_ACCESS_CLIENT_ID = "2fae566aff2518bf61bda9c74e67e7d3.access";
  const task = baseTask("task-runner-client-id");
  await createTaskRecord(env, task);
  const registered = await registerRunnerClaim(env, task, "tc-client-id");
  assert.equal(registered?.ok, true);
  const response = await handleRunnerClaim(claimRequest({ repo: REPO, task_id: task.taskId, tool_call_id: "tc-client-id", claim_id: registered.claimId, tenant_key: registered.tenantKey, run_id: 4242, run_attempt: 1 }), env, { actorType: "service", serviceTokenName: "2fae566aff2518bf61bda9c74e67e7d3.access" });
  assert.equal(response.status, 200);
  assert.ok((await response.json()).token);
  const rejected = await handleRunnerClaim(claimRequest({ repo: REPO, task_id: task.taskId, tool_call_id: "tc-client-id", claim_id: registered.claimId, tenant_key: registered.tenantKey, run_id: 4242, run_attempt: 1 }), env, { actorType: "service", serviceTokenName: "untrusted-client.access" });
  assert.equal(rejected.status, 403);
});

test("runner claims a one-time token after run verification and streams deduplicated output batches", async () => {
  const run = { id: 4242, path: ".github/workflows/workspace-runner.yml", event: "workflow_dispatch", head_branch: "main", status: "in_progress", run_attempt: 1, display_title: "Workspace Exec tc-live · mcp-0", created_at: new Date().toISOString(), html_url: "https://github.com/acme-org/test-repo/actions/runs/4242", repository: { full_name: REPO } };
  const { env, calls } = makeEnv({ run });
  const task = baseTask("task-stream-0004");
  await createTaskRecord(env, task);
  const registered = await registerRunnerClaim(env, task, "tc-live");
  assert.equal(registered?.ok, true);
  const otherOwner = await registerRunnerClaim(env, { ...task, userId: "user-2", taskId: "task-stream-other" }, "tc-other-user");
  assert.equal(otherOwner.ok, false);
  assert.equal(otherOwner.reason, "runner_branch_owned_by_another_task");
  assert.match(registered.claimId, /^[A-Za-z0-9_-]{32,128}$/);
  assert.match(registered.tenantKey, /^[0-9a-f]{64}$/);
  const identity = { repo: REPO, task_id: task.taskId, tool_call_id: "tc-live", claim_id: registered.claimId, tenant_key: registered.tenantKey };

  assert.equal((await handleRunnerClaim(claimRequest({ ...identity, run_id: 4242, run_attempt: 1 }), env, USER)).status, 403);
  assert.equal((await handleRunnerClaim(claimRequest({ ...identity, tool_call_id: "tc-other", run_id: 4242, run_attempt: 1 }), env, RUNNER)).status, 404);
  assert.equal((await handleRunnerClaim(claimRequest({ repo: REPO, task_id: task.taskId, tool_call_id: "tc-live", run_id: 4242, run_attempt: 1 }), env, RUNNER)).status, 404);
  assert.equal((await handleRunnerClaim(claimRequest({ ...identity, branch: "code/another-task", run_id: 4242, run_attempt: 1 }), env, RUNNER)).status, 404);
  const claimed = await handleRunnerClaim(claimRequest({ ...identity, run_id: 4242, run_attempt: 1 }), env, RUNNER);
  assert.equal(claimed.status, 200);
  const claimPayload = await claimed.json();
  const { token } = claimPayload;
  assert.equal(claimPayload.runId, 4242);
  assert.equal(claimPayload.runUrl, "https://github.com/acme-org/test-repo/actions/runs/4242");
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(calls.some((c) => c.name === "get_run" && c.arguments.run_id === 4242));
  const retriedClaim = await handleRunnerClaim(claimRequest({ ...identity, run_id: 4242, run_attempt: 1 }), env, RUNNER);
  assert.equal(retriedClaim.status, 200);
  const retriedPayload = await retriedClaim.json();
  assert.equal(retriedPayload.idempotent, true);
  assert.equal(retriedPayload.token, token);
  assert.equal(retriedPayload.runUrl, "https://github.com/acme-org/test-repo/actions/runs/4242");
  assert.equal(calls.filter((call) => call.name === "get_run").length, 1);

  const batch = { ...identity, seq: 1, events: [{ type: "command.started", data: { index: 0, command: "npm test" } }, { type: "output", data: { index: 0, stream: "stdout", lines: ["ok 1"] } }, { type: "status", data: { to: "DELIVERED" } }] };
  assert.equal((await handleRunnerEvents(claimRequest(batch, "x".repeat(43)), env, RUNNER)).status, 401);
  assert.equal((await handleRunnerEvents(claimRequest(batch), env, RUNNER)).status, 401);
  assert.equal((await handleRunnerEvents(claimRequest(batch, token), env, RUNNER)).status, 200);
  const dup = await handleRunnerEvents(claimRequest(batch, token), env, RUNNER);
  assert.equal((await dup.json()).duplicate, true);
  const events = (await readEvents(env, task)).events;
  assert.deepEqual(events.map((e) => e.type), ["command.started", "output"]);
  assert.equal(events[1].data.toolCallId, "tc-live");
  assert.deepEqual(await closeRunnerClaim(env, task, "tc-live"), { claimed: true, received: 2, tokenExpired: false, degraded: false, streamComplete: false });
  assert.equal((await handleRunnerEvents(claimRequest({ ...batch, seq: 2 }, token), env, RUNNER)).status, 401);
  assert.equal(await sha256Hex("a"), "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
});

test("claim verification rejects runs that do not match the dispatch", async () => {
  const run = { id: 5, path: ".github/workflows/workspace-runner.yml", event: "workflow_dispatch", head_branch: "main", status: "in_progress", run_attempt: 1, display_title: "Workspace Exec tc-other · mcp-0", created_at: new Date().toISOString(), repository: { full_name: REPO } };
  const { env } = makeEnv({ run });
  const task = baseTask("task-stream-0005");
  await createTaskRecord(env, task);
  const reg = await registerRunnerClaim(env, task, "tc-a");
  const res = await handleRunnerClaim(claimRequest({ repo: REPO, task_id: task.taskId, tool_call_id: "tc-a", claim_id: reg.claimId, tenant_key: reg.tenantKey, run_id: 5, run_attempt: 1 }), env, RUNNER);
  assert.equal(res.status, 403);
});

test("claim pointers are isolated by tenant dimension and opaque random claim ID", async () => {
  const { env } = makeEnv();
  const taskA = baseTask("task-tenant-iso");
  const taskB = { ...baseTask("task-tenant-iso"), userId: "user-2", actorId: "user-2", branch: "code/demo-user-2" };
  await createTaskRecord(env, taskA);
  await createTaskRecord(env, taskB);
  const regA = await registerRunnerClaim(env, taskA, "tc-same");
  const regB = await registerRunnerClaim(env, taskB, "tc-same");
  assert.equal(regA.ok, true);
  assert.equal(regB.ok, true);
  assert.notEqual(regA.claimId, regB.claimId);
  assert.notEqual(regA.tenantKey, regB.tenantKey);
  assert.notEqual(runnerClaimPointerKey(regA.tenantKey, regA.claimId), runnerClaimPointerKey(regB.tenantKey, regA.claimId));
  assert.equal(await runnerTenantKey("user-1"), regA.tenantKey);
  // Cross-tenant lookup with A's claimId and B's tenantKey fails closed (404)
  const cross = await handleRunnerClaim(claimRequest({ repo: REPO, task_id: taskA.taskId, tool_call_id: "tc-same", claim_id: regA.claimId, tenant_key: regB.tenantKey, run_id: 1, run_attempt: 1 }), env, RUNNER);
  assert.equal(cross.status, 404);
  // Predictable legacy claim_id rejected (404)
  const legacy = await handleRunnerClaim(claimRequest({ repo: REPO, task_id: taskA.taskId, tool_call_id: "tc-same", claim_id: "tc-same", tenant_key: regA.tenantKey, run_id: 1, run_attempt: 1 }), env, RUNNER);
  assert.equal(legacy.status, 404);
});

test("executor backfills final log tail when token expired or stream degraded even after partial output", async () => {
  // Case A: token expired after partial batch (received > 0)
  const storage = memoryStorage();
  const now = Date.now();
  await registerClaim(storage, { toolCallId: "tc-exp", claimId: "c".repeat(32), userId: "user-1" }, now);
  await acceptClaim(storage, { toolCallId: "tc-exp", claimId: "c".repeat(32), userId: "user-1", runId: 9, runCreatedAt: new Date(now).toISOString(), tokenHash: "h" }, now);
  const expired = await verifyClaimBatch(storage, { toolCallId: "tc-exp", claimId: "c".repeat(32), userId: "user-1", tokenHash: "h", seq: 1 }, now + STREAM_TOKEN_TTL_MS + 1);
  assert.equal(expired.status, 410);
  const closed = await closeClaim(storage, "tc-exp");
  assert.equal(closed.tokenExpired, true);
  assert.equal(closed.degraded, true);
  assert.equal(closed.streamComplete, false);

  // Case B: workspace_exec receives partial streamed output, then token expires/interrupts -> final log tail IS appended
  const run = { id: 8080, path: ".github/workflows/workspace-runner.yml", event: "workflow_dispatch", head_branch: "main", status: "in_progress", run_attempt: 1, display_title: "Workspace Exec tc-tail · mcp-0", created_at: new Date().toISOString(), repository: { full_name: REPO } };
  const { env } = makeEnv({ run });
  env.GITHUB_ACCESS_TOKEN = "unused";
  env.AUTH_ALLOWED_REPOS = REPO;
  const audits = new Map();
  env.AUDIT = { idFromName: (k) => k, get: (k) => { if (!audits.has(k)) { const inst = new AuditRecord({ storage: memoryStorage() }, env); audits.set(k, { fetch: (u, i) => inst.fetch(new Request(u, i)) }); } return audits.get(k); } };
  const execCtx = createExecutionEnvelope({ user: "user-1", repo: REPO, ref: "main", taskId: "task-tail-0001", operation: "workspace.init" });
  const task = { ...baseTask("task-tail-0001"), branch: "code/tail", correlationId: execCtx.correlation_id, executionContext: execCtx, workspaceSnapshots: [] };
  await createTaskRecord(env, task);
  const principal = { ...USER, email: "dev@example.com", capabilitySet: ["workspace:exec"] };
  const res = await executeWorkspaceTool({
    env, principal, task, toolName: "workspace_exec", agentProvider: "gpt", toolCallId: "tc-tail",
    args: { commands: ["npm test"] },
    runnerDispatch: async (payload) => {
      assert.match(payload.claimId, /^[A-Za-z0-9_-]{32,128}$/);
      assert.match(payload.tenantKey, /^[0-9a-f]{64}$/);
      const claimed = await handleRunnerClaim(claimRequest({ repo: REPO, task_id: task.taskId, branch: task.branch, tool_call_id: "tc-tail", claim_id: payload.claimId, tenant_key: payload.tenantKey, run_id: 8080, run_attempt: 1 }), env, RUNNER);
      const { token } = await claimed.json();
      await handleRunnerEvents(claimRequest({ repo: REPO, task_id: task.taskId, branch: task.branch, tool_call_id: "tc-tail", claim_id: payload.claimId, tenant_key: payload.tenantKey, seq: 1, events: [{ type: "output", data: { index: 0, lines: ["partial line 1"] } }] }, token), env, RUNNER);
      // Simulate interrupted push: no final:true batch arrives
      return { status: "completed", afterSha: "a".repeat(40), changedPaths: [], logs: ["partial line 1\nfinal tail line 2"], runId: 8080 };
    },
  });
  assert.equal(res.ok, true);
  const all = (await readEvents(env, task)).events;
  const outputLines = all.filter((e) => e.type === "output").flatMap((e) => e.data.lines);
  assert.ok(outputLines.includes("partial line 1"));
  assert.ok(outputLines.includes("final tail line 2"));
  const tailEvent = all.find((e) => e.type === "output" && e.data.tail === true);
  assert.ok(tailEvent);
  assert.equal(tailEvent.data.partialRecovery, true);
});