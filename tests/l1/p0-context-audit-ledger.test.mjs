import test from "node:test";
import assert from "node:assert/strict";
import { createExecutionEnvelope } from "../../src/contracts/v1/execution-context.mjs";
import { assertPolicyBinding } from "../../src/policy/index.mjs";

const REPO_A = "tianxin1300/openmanus-v2";
const REPO_B = "other-org/other-repo";

test("P0-3: assertPolicyBinding enforces user, valid repo/ref, ALLOW decision, and strict scope match", () => {
  const ctx = createExecutionEnvelope({ user: "user-a", repo: REPO_A, ref: "main", taskId: "t1" });
  const allow = { allowed: true, decision: "ALLOW", reason: "policy_checks_passed" };

  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "main", task: "t1" } }).ok, true);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: "bad", ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "bad..ref", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-b", repo: REPO_A, ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_B, ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "other", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "main", task: "t2" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: { allowed: false, decision: "DENY", reason: "nope" }, scope: { principal: "user-a", repo: REPO_A, ref: "main", task: "t1" } }).ok, false);
});
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { auditFor, registerCorrelationTask } from "../../src/audit/index.mjs";
import { buildEventEnvelope, validateEvent } from "../../src/contracts/v1/event-schema.mjs";
import { startTask } from "../../src/orchestrator/entry.mjs";
import { recoverAudit } from "../../src/orchestrator/evidence.mjs";
import { approveTask } from "../../src/orchestrator/tasks.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, getTaskRecord } from "../../src/workflow/task-store.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

function makeMemoryStorage() {
  const store = new Map();
  return {
    get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
    put: async (k, v) => { store.set(k, structuredClone(v)); },
    delete: async (k) => store.delete(k),
    setAlarm: async () => {},
  };
}

function makeDoBinding(DoClass, envRef, options = {}) {
  const instances = new Map();
  const stateOf = (name) => {
    if (!instances.has(name)) {
      const storage = makeMemoryStorage();
      instances.set(name, new DoClass({ storage }, envRef));
    }
    return instances.get(name);
  };
  return {
    idFromName: (name) => name,
    get: (name) => ({
      fetch: async (url, init) => {
        if (options.failWhen?.(name, url, init)) return Response.json({ error: "audit_down" }, { status: 500 });
        return stateOf(name).fetch(url instanceof Request ? url : new Request(url, init));
      },
    }),
  };
}

const USER_A = { userId: "user-a", actorId: "user-a", actorType: "user", authnMethod: "access" };

function makeP0Env({ failAuditWhen, mcpHandler } = {}) {
  const env = {
    ...githubAppTestBindings([REPO_A, REPO_B]),
    MCP_DISPATCH_TOKEN: "test-tok",
    MY_GITHUB_MCP: {
      fetch: async (req) => (mcpHandler ? mcpHandler(req) : Promise.reject(new Error("unexpected_mcp_call"))),
    },
  };
  env.TASKS = makeDoBinding(TaskRecord, env);
  env.AUDIT = makeDoBinding(AuditRecord, env, { failWhen: failAuditWhen });
  return env;
}

test("P0-2: event envelope overwrites forged reserved keys and AuditRecord keeps terminal events on bounded roll", async () => {
  const task = {
    taskId: "t-ev-1", userId: USER_A.userId, repo: REPO_A, ref: "main",
    parentTaskId: "parent-0", correlationId: "corr-parent-0",
  };
  const ev = buildEventEnvelope(task, "task.received", {
    event_id: "forged", eventId: "forged-2", task_id: "forged-t", taskId: "forged-t2",
    correlation_id: "forged-c", correlationId: "forged-c2", parent_task_id: "forged-p",
    schema_version: 99, schemaVersion: "v99", type: "forged.type",
    occurred_at: "1999-01-01T00:00:00Z", timestamp: "1999-01-01T00:00:00Z", legitNote: "kept",
  });
  assert.equal(validateEvent(ev).ok, true);
  assert.notEqual(ev.event_id, "forged");
  assert.equal(ev.schema_version, 1);
  assert.equal(ev.task_id, "t-ev-1");
  assert.equal(ev.correlation_id, "corr-parent-0");
  assert.equal(ev.parent_task_id, "parent-0");
  assert.equal(ev.type, "task.received");
  assert.equal(ev.payload.legitNote, "kept");
  assert.equal(ev.payload.event_id, undefined);
  assert.equal(ev.payload.type, undefined);

  const env = makeP0Env();
  const auditStub = env.AUDIT.get(env.AUDIT.idFromName(USER_A.userId + "\u0000" + REPO_A + "\u0000" + task.taskId));
  await auditStub.fetch("https://audit.internal/config/max-events", { method: "POST", body: JSON.stringify({ maxEvents: 4 }) });
  await auditFor(env, task).write(buildEventEnvelope(task, "task.delivered", { note: "terminal-keep" }));
  for (let i = 0; i < 6; i++) {
    await auditFor(env, task).write(buildEventEnvelope(task, "task.step.started", { seq: i }));
  }
  const retained = await auditFor(env, task).read();
  assert.equal(retained.length, 4);
  assert.equal(retained.some((e) => e.type === "task.delivered"), true);
});

test("P0-4 & P0-5: pre-effect audit failure returns 503 without side effects and post-effect failure recovers via /audit/recover", async () => {
  let mergeCalls = 0;
  let failAudit = true;
  const env = makeP0Env({
    failAuditWhen: (_name, url) => failAudit && String(url).includes("/append"),
    mcpHandler: async (req) => {
      const rpc = await req.json();
      if (rpc.params.name === "merge_pr") {
        mergeCalls += 1;
        return Response.json({
          jsonrpc: "2.0", id: rpc.id,
          result: { content: [{ type: "text", text: JSON.stringify({ merged: true, sha: "f".repeat(40) }) }] },
        });
      }
      throw new Error("unexpected_mcp:" + rpc.params.name);
    },
  });

  // Pre-effect startTask audit failure returns 503
  const fakeProvider = {
    provider: "groq", model: "openai/gpt-oss-120b", lastUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
    complete: async () => JSON.stringify({ steps: [{ id: "step-1", title: "Step" }] }),
  };
  const startFail = await startTask("Pre-fail", REPO_A, env, USER_A, fakeProvider);
  assert.equal(startFail.status, 503);

  const task = {
    taskId: "t-p0-merge", userId: USER_A.userId, repo: REPO_A, ref: "main",
    parentTaskId: null, correlationId: "corr-t-p0-merge", auditState: "complete",
    status: "AWAITING_APPROVAL", version: 1, instruction: "Update docs",
    branch: "code/task-p0merge", headSha: "a".repeat(40),
    ci: { runId: 101, runUrl: "https://github.com/" + REPO_A + "/actions/runs/101", conclusion: "success" },
    pr: { number: 42, url: "https://github.com/" + REPO_A + "/pull/42" },
    diff: [{ path: "docs/p0.md", status: "added" }],
    steps: [{ id: "server-approval", status: "in_progress", source: "server" }],
  };
  await createTaskRecord(env, task);
  await registerCorrelationTask(env, task);

  // Pre-merge audit failure returns 503 with ZERO merge_pr calls
  const preFail = await approveTask("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge/approve?repo=" + encodeURIComponent(REPO_A)), env, USER_A);
  assert.equal(preFail.status, 503);
  assert.equal(mergeCalls, 0);

  // Fail only post-merge terminal audit writes
  failAudit = false;
  env.AUDIT = makeDoBinding(AuditRecord, env, {
    failWhen: (_name, url, init) => {
      if (!String(url).includes("/append")) return false;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      return body.type === "task.approved" || body.type === "git.pr.merged";
    },
  });

  const partialRes = await approveTask("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge/approve?repo=" + encodeURIComponent(REPO_A)), env, USER_A);
  assert.equal(partialRes.status, 503);
  const partialBody = await partialRes.json();
  assert.equal(partialBody.error, "audit_partial");
  assert.equal(partialBody.status, "PARTIALLY_DELIVERED");
  assert.equal(partialBody.recoverable, true);
  assert.equal(mergeCalls, 1);

  // Restore AUDIT DO and recover
  env.AUDIT = makeDoBinding(AuditRecord, env);
  const recRes = await recoverAudit("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge/audit/recover?repo=" + encodeURIComponent(REPO_A)), env, USER_A);
  assert.equal(recRes.status, 200);
  const recBody = await recRes.json();
  assert.equal(recBody.recovered, true);
  assert.equal(recBody.status, "DELIVERED");
  assert.equal(recBody.auditState, "complete");

  const updated = await getTaskRecord(env, USER_A.userId, REPO_A, "t-p0-merge");
  assert.equal(updated.status, "DELIVERED");
  assert.equal(updated.auditState, "complete");
});
