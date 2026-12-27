import test from "node:test";
import assert from "node:assert/strict";
import { advanceWorkspaceExecAlarm } from "../../src/workspace/runner-alarm.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { mountMcpTools } from "../../src/tools/mcp-catalog.mjs";
import { callMcp } from "../../src/tools/mcp-rpc.mjs";
import { scheduleTaskAlarm, takeDueTaskAlarm } from "../../src/workflow/alarm-scheduler.mjs";

function makeStorage(seed = {}) {
  const values = new Map(Object.entries(seed));
  let alarm = null;
  return {
    async get(key) { return values.has(key) ? structuredClone(values.get(key)) : undefined; },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { values.delete(key); },
    async setAlarm(when) { alarm = when; },
    async deleteAlarm() { alarm = null; },
    getAlarm() { return alarm; },
    values,
  };
}

test("Worker subrequest exhaustion has its own error code and is not translated to HTTP 413", async () => {
  const env = { MCP_DISPATCH_TOKEN: "test-token", MY_GITHUB_MCP: { fetch: async () => { throw new Error("Too many subrequests"); } } };
  await assert.rejects(() => callMcp(env, "tools/list", {}), (error) => {
    assert.equal(error.code, "worker_subrequest_limit_exceeded");
    assert.match(error.message, /worker_subrequest_limit_exceeded/);
    assert.doesNotMatch(error.message, /413/);
    return true;
  });
});

test("MCP mount diagnostics report duplicates, forbidden tools, and missing workspace capabilities", async () => {
  const result = await mountMcpTools({}, { listSpecs: async () => [
    { name: "get_branch", description: "branch lookup" },
    { name: "get_branch", description: "duplicate branch lookup" },
    { name: "set_secret", description: "must not mount" },
    { name: "get_run", description: "run lookup" },
  ] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics.duplicateTools, ["get_branch"]);
  assert.deepEqual(result.diagnostics.filteredTools, ["set_secret"]);
  assert.ok(result.diagnostics.missingRequired.includes("dispatch_workflow"));
  assert.equal(result.diagnostics.advertisedCount, 4);
  assert.equal(result.diagnostics.mountedCount, 2);
  assert.equal(result.tools.length, 2);
});

const pendingState = (patch = {}) => ({
  status: "pending", phase: "get_run", repo: "acme/repo", taskId: "task-runner-1",
  toolCallId: "tc-runner-1", requestId: "mcp-" + "a".repeat(48),
  snapshotSha: "1".repeat(40), deadlineAt: Date.now() + 300000, runId: 7001,
  attempts: 0, ...patch,
});

test("workspace runner advances one GitHub API stage per DO alarm", async () => {
  const storage = makeStorage({ workspaceExec: pendingState() });
  const calls = [];
  let scheduled = 0;
  const callTool = async (_env, name, args) => {
    calls.push({ name, args });
    if (name === "get_run") return { structuredContent: { id: 7001, status: "completed", conclusion: "success", html_url: "https://github.com/acme/repo/actions/runs/7001" } };
    if (name === "list_run_jobs") return { structuredContent: { jobs: [{ id: 7002, name: "exec", conclusion: "success" }] } };
    if (name === "get_job_logs") return { content: [{ type: "text", text:
      "\u001b[36;1mecho \\\"STREAM_CLAIM_REASON=missing_access_credentials\\\"\u001b[0m\n" +
      "\u001b[36;1mconsole.warn(\\\"STREAM_WARNING=推送令牌缺失\\\")\u001b[0m\n" +
      "STREAM_BATCHES_SENT=1\nAFTER_SHA=" + "2".repeat(40) +
      "\nCHANGED_PATHS=" + JSON.stringify(["src/a.mjs"]) +
      "\nCOMMAND: git branch --show-current\nEXIT_CODE: 0\nSTDOUT:\nmain\n##[group]Run actions/upload-artifact@v4" }] };
    throw new Error("unexpected_tool:" + name);
  };
  await advanceWorkspaceExecAlarm({ env: {}, task: {}, storage, callTool, setAlarm: async (when) => { scheduled = when; } });
  assert.deepEqual(calls.map((item) => item.name), ["get_run"]);
  assert.equal((await storage.get("workspaceExec")).phase, "get_jobs");
  assert.ok(scheduled > Date.now());

  await advanceWorkspaceExecAlarm({ env: {}, task: {}, storage, callTool, setAlarm: async (when) => { scheduled = when; } });
  assert.deepEqual(calls.map((item) => item.name), ["get_run", "list_run_jobs"]);
  assert.equal((await storage.get("workspaceExec")).phase, "get_logs");

  await advanceWorkspaceExecAlarm({ env: {}, task: {}, storage, callTool, setAlarm: async (when) => { scheduled = when; } });
  const result = await storage.get("workspaceExec");
  assert.equal(result.status, "completed");
  assert.equal(result.runId, 7001);
  assert.equal(result.afterSha, "2".repeat(40));
  assert.deepEqual(result.changedPaths, ["src/a.mjs"]);
  assert.equal(result.streamBatches, 1);
  assert.equal(result.claimReason, null);
  assert.equal(result.streamWarning, null);
  assert.deepEqual(result.logs, ["$ git branch --show-current\nmain"]);
  assert.deepEqual(calls.map((item) => item.name), ["get_run", "list_run_jobs", "get_job_logs"]);
});

test("worker subrequest exhaustion is classified and exponentially rescheduled, never as HTTP 413", async () => {
  const storage = makeStorage({ workspaceExec: pendingState() });
  const before = Date.now();
  let scheduled = 0;
  const callTool = async () => { const error = new Error("worker_subrequest_limit_exceeded"); error.code = "worker_subrequest_limit_exceeded"; throw error; };
  await advanceWorkspaceExecAlarm({ env: {}, task: {}, storage, callTool, setAlarm: async (when) => { scheduled = when; } });
  const result = await storage.get("workspaceExec");
  assert.equal(result.status, "pending");
  assert.equal(result.lastErrorCode, "worker_subrequest_limit_exceeded");
  assert.ok(scheduled - before >= 1500);
  assert.equal(result.error, undefined);
});

test("TaskRecord persists the claimed run_id and arms the first DO segment", async () => {
  const storage = makeStorage();
  const record = new TaskRecord({ storage }, {});
  const post = (path, body) => record.fetch(new Request("https://task.internal" + path, { method: "POST", body: JSON.stringify(body) }));
  const created = await post("/create", { taskId: "task-runner-1", userId: "user-1", repo: "acme/repo", status: "CHAT", version: 1 });
  assert.equal(created.status, 201);
  const started = await post("/workspace-exec/start", {
    taskId: "task-runner-1", repo: "acme/repo", toolCallId: "tc-runner-1",
    requestId: "mcp-" + "a".repeat(48), branch: "code/task-runner-1",
    snapshotSha: "1".repeat(40), timeoutMs: 120000, readOnly: false,
  });
  assert.equal(started.status, 200);
  await post("/claim/register", { toolCallId: "tc-runner-1", claimId: "claim-123", userId: "user-1" });
  const accepted = await post("/claim/accept", {
    toolCallId: "tc-runner-1", claimId: "claim-123", userId: "user-1",
    runId: 7001, runCreatedAt: new Date().toISOString(), runUrl: "https://github.com/acme/repo/actions/runs/7001", tokenHash: "a".repeat(64),
  });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).runId, 7001);
  const state = await storage.get("workspaceExec");
  assert.equal(state.runId, 7001);
  assert.equal(state.phase, "get_run");
  assert.equal(state.runUrl, "https://github.com/acme/repo/actions/runs/7001");
  assert.ok(storage.getAlarm() > Date.now());
  const read = await record.fetch(new Request("https://task.internal/workspace-exec/read?tool_call_id=tc-runner-1"));
  assert.equal((await read.json()).runId, 7001);
  const repeated = await post("/claim/accept", {
    toolCallId: "tc-runner-1", claimId: "claim-123", userId: "user-1",
    runId: 7001, runCreatedAt: new Date().toISOString(), runUrl: "https://github.com/acme/repo/actions/runs/7001", tokenHash: "a".repeat(64),
  });
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).alreadyClaimed, true);
});

test("task alarm lanes persist independently and advance the earliest due lane", async () => {
  const storage = makeStorage();
  const now = Date.now();
  await scheduleTaskAlarm(storage, "ci", now + 30000);
  await scheduleTaskAlarm(storage, "deploy", now + 20000);
  await scheduleTaskAlarm(storage, "approval-expiry", now + 60000);
  await scheduleTaskAlarm(storage, "workspace", now + 10000);
  const schedule = await storage.get("alarmSchedule");
  assert.deepEqual(Object.keys(schedule).sort(), ["approval-expiry", "ci", "deploy", "workspace"]);
  assert.equal(storage.getAlarm(), Math.min(...Object.values(schedule)));
  const first = await takeDueTaskAlarm(storage, now + 11000);
  assert.equal(first.lane, "workspace");
  assert.equal(storage.getAlarm(), schedule.deploy);
  const second = await takeDueTaskAlarm(storage, now + 21000);
  assert.equal(second.lane, "deploy");
  assert.equal((await storage.get("alarmSchedule")).ci, schedule.ci);
});

test("TaskRecord DO alarm advances workspace without overwriting deploy CI or approval lanes", async () => {
  const now = Date.now();
  const storage = makeStorage({
    task: { taskId: "task-multilane", userId: "user-1", repo: "acme/repo", status: "AWAITING_APPROVAL", version: 1, deployStatus: "pending", ci: { status: "pending" }, approvalExpiresAt: new Date(now + 60000).toISOString() },
    workspaceExec: pendingState({ phase: "wait_claim", runId: null }),
  });
  const record = new TaskRecord({ storage }, {});
  await scheduleTaskAlarm(storage, "workspace", now + 1000);
  await scheduleTaskAlarm(storage, "deploy", now + 10000);
  await scheduleTaskAlarm(storage, "ci", now + 20000);
  await scheduleTaskAlarm(storage, "approval-expiry", now + 60000);
  const dueSchedule = await storage.get("alarmSchedule");
  dueSchedule.workspace = now - 1;
  await storage.put("alarmSchedule", dueSchedule);
  await storage.setAlarm(now - 1);
  await record.alarm();
  assert.equal((await storage.get("workspaceExec")).status, "pending");
  assert.equal((await storage.get("workspaceExec")).attempts, 1);
  const remaining = await storage.get("alarmSchedule");
  assert.deepEqual(Object.keys(remaining).sort(), ["approval-expiry", "ci", "deploy", "workspace"]);
  assert.ok(remaining.deploy > remaining.workspace);
  assert.ok(remaining.ci > remaining.deploy);
  assert.ok(remaining["approval-expiry"] > remaining.ci);
});

test("TaskRecord cancellation persists workspace cancelled and clears all alarm lanes", async () => {
  const storage = makeStorage({ task: { taskId: "task-cancel", userId: "user-1", repo: "acme/repo", status: "EXECUTING", version: 1 } });
  const record = new TaskRecord({ storage }, {});
  await storage.put("workspaceExec", pendingState());
  await scheduleTaskAlarm(storage, "workspace", Date.now() + 1000);
  await scheduleTaskAlarm(storage, "deploy", Date.now() + 2000);
  const response = await record.fetch(new Request("https://task.internal/update", { method: "POST", body: JSON.stringify({ taskId: "task-cancel", expectedVersion: 1, status: "CANCELLED", patch: { cancelRequestedAt: new Date().toISOString() } }) }));
  assert.equal(response.status, 200);
  assert.equal((await storage.get("workspaceExec")).status, "cancelled");
  assert.equal(await storage.get("alarmSchedule"), undefined);
  assert.equal(storage.getAlarm(), null);
  await record.alarm();
  assert.equal((await storage.get("workspaceExec")).status, "cancelled");
});

test("non-read-only workspace execution discovers a dispatched Runner when the claim callback is lost", async () => {
  const requestId = "mcp-" + "a".repeat(48);
  const storage = makeStorage({ workspaceExec: pendingState({ phase: "wait_claim", readOnly: false, runId: null, requestId }) });
  const calls = [];
  await advanceWorkspaceExecAlarm({
    env: {}, task: {}, storage,
    callTool: async (_env, name, args) => {
      calls.push({ name, args });
      if (name === "list_runs") return { structuredContent: { workflow_runs: [{
        id: 7001, path: ".github/workflows/workspace-runner.yml", event: "workflow_dispatch",
        head_branch: "main", display_title: "Workspace Exec tc-runner-1 · " + requestId,
        html_url: "https://github.com/acme/repo/actions/runs/7001"
      }] } };
      throw new Error("unexpected_tool:" + name);
    },
    setAlarm: async () => {},
  });
  const state = await storage.get("workspaceExec");
  assert.deepEqual(calls.map(x => x.name), ["list_runs"]);
  assert.equal(state.phase, "get_run");
  assert.equal(state.runId, 7001);
});

test("workspace finish endpoint persists timeout and cancellation as terminal states", async () => {
  for (const status of ["timed_out", "cancelled"]) {
    const storage = makeStorage({ task: { taskId: "task-runner-1", repo: "acme/repo", status: "EXECUTING" }, workspaceExec: pendingState() });
    const record = new TaskRecord({ storage }, {});
    const response = await record.fetch(new Request("https://task.internal/workspace-exec/finish", {
      method: "POST", body: JSON.stringify({ toolCallId: "tc-runner-1", status, error: status }),
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, status);
    assert.equal((await storage.get("workspaceExec")).turnStatus, "failed");
  }
});

test("workspace deadline finalizes a lost Runner claim and never leaves pending state", async () => {
  const storage = makeStorage({ workspaceExec: pendingState({ phase: "wait_claim", runId: null, deadlineAt: Date.now() - 1 }) });
  let calls = 0;
  await advanceWorkspaceExecAlarm({ env: {}, task: {}, storage, callTool: async () => { calls++; throw new Error("must_not_lookup_after_deadline"); }, setAlarm: async () => {} });
  const result = await storage.get("workspaceExec");
  assert.equal(result.status, "timed_out");
  assert.equal(result.error, "runner_claim_timeout");
  assert.equal(calls, 0);
});

test("TaskRecord workspace start is idempotent for the same tool call and rejects a competing dispatch", async () => {
  const storage = makeStorage({ task: { taskId: "task-runner-1", userId: "user-1", repo: "acme/repo", status: "EXECUTING", version: 1 } });
  const record = new TaskRecord({ storage }, {});
  const body = { taskId: "task-runner-1", repo: "acme/repo", toolCallId: "tc-runner-1", requestId: "mcp-" + "a".repeat(48), branch: "code/task-runner-1", snapshotSha: "1".repeat(40), timeoutMs: 120000, readOnly: false };
  const send = (payload) => record.fetch(new Request("https://task.internal/workspace-exec/start", { method: "POST", body: JSON.stringify(payload) }));
  assert.equal((await send(body)).status, 200);
  const repeated = await (await send(body)).json();
  assert.equal(repeated.alreadyStarted, true);
  const competing = await send({ ...body, toolCallId: "tc-runner-2", requestId: "mcp-" + "b".repeat(48) });
  assert.equal(competing.status, 409);
});

test("workspace timeout finalizes execution, closes claim, releases its branch lease and allows a new execution", async () => {
  const taskId = "task-timeout-cleanup";
  const toolCallId = "tc-timeout-cleanup";
  const state = pendingState({ taskId, toolCallId, repo: "acme/repo", branch: "code/" + taskId, deadlineAt: Date.now() - 1 });
  const lease = { userId: "user-1", repo: "acme/repo", taskId, branch: state.branch, leaseId: "lease-1", expiresAt: Date.now() + 60000 };
  const storage = makeStorage({
    task: { taskId, repo: "acme/repo", status: "EXECUTING" },
    workspaceExec: state,
    ["claim:" + toolCallId]: { toolCallId, claimed: true, tokenHash: "secret-hash", closed: false },
    branchOwnerLease: lease,
    claimPointer: { taskId, toolCallId, claimId: "claim-1" },
  });
  let alarm = 0;
  await advanceWorkspaceExecAlarm({ env: {}, task: {}, storage, callTool: async () => { throw new Error("must_not_call_runner"); }, setAlarm: async when => { alarm = when; } });
  const terminal = await storage.get("workspaceExec");
  assert.equal(terminal.status, "timed_out");
  assert.equal(terminal.turnStatus, "failed");
  assert.equal((await storage.get("claim:" + toolCallId)).closed, true);
  assert.equal((await storage.get("claim:" + toolCallId)).tokenHash, null);
  assert.equal(await storage.get("branchOwnerLease"), undefined);
  assert.equal(await storage.get("claimPointer"), undefined);

  const record = new TaskRecord({ storage }, {});
  const response = await record.fetch(new Request("https://task.internal/workspace-exec/start", {
    method: "POST",
    body: JSON.stringify({ taskId, repo: "acme/repo", toolCallId: "tc-next", requestId: "mcp-" + "b".repeat(48), branch: "code/" + taskId, snapshotSha: "2".repeat(40), timeoutMs: 120000, readOnly: false }),
  }));
  assert.equal(response.status, 200);
  assert.equal((await storage.get("workspaceExec")).toolCallId, "tc-next");
});