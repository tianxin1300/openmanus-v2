import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createExecutionEnvelope,
  deriveCorrelationId,
  updateExecutionOperation,
  assertImmutableTaskPatch,
  isValidRef,
  isValidRepo,
} from "../../src/contracts/v1/execution-context.mjs";
import { buildEventEnvelope, validateEvent } from "../../src/contracts/v1/event-schema.mjs";
import { assertPolicyBinding, evaluatePolicy } from "../../src/policy/index.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, updateTaskRecord, getTaskRecord } from "../../src/workflow/task-store.mjs";
import { registerCorrelationTask, auditFor } from "../../src/audit/index.mjs";
import { approveTask, readTask } from "../../src/orchestrator/tasks.mjs";
import { readTaskEvidence, queryEvidence, recoverAudit } from "../../src/orchestrator/evidence.mjs";
import { startTask } from "../../src/orchestrator/entry.mjs";

function makeMemoryStorage() {
  const data = new Map();
  return {
    data,
    get: async (k) => (data.has(k) ? structuredClone(data.get(k)) : undefined),
    put: async (k, v) => { data.set(k, structuredClone(v)); },
    delete: async (k) => { data.delete(k); },
    setAlarm: async () => {},
  };
}

function makeDoBinding(DoClass, envRef, options = {}) {
  const instances = new Map();
  const getState = (key) => {
    if (!instances.has(key)) {
      const storage = makeMemoryStorage();
      const instance = new DoClass({ storage }, envRef);
      instances.set(key, { storage, instance });
    }
    return instances.get(key);
  };
  return {
    instances,
    idFromName: (name) => name,
    get: (name) => ({
      fetch: async (url, init) => {
        if (options.failWhen?.(name, url, init)) {
          return Response.json({ error: "audit_down" }, { status: 500 });
        }
        const { instance } = getState(name);
        const req = url instanceof Request ? url : new Request(url, init);
        return instance.fetch(req);
      },
    }),
  };
}

const REPO_A = "tianxin1300/openmanus-v2";
const REPO_B = "other-org/other-repo";
const USER_A = { userId: "user-a", actorId: "user-a", actorType: "user", authnMethod: "access" };
const USER_B = { userId: "user-b", actorId: "user-b", actorType: "user", authnMethod: "access" };

function makeEnv({ failAuditWhen, mcpHandler } = {}) {
  const env = {
    AUTH_ALLOWED_REPOS: REPO_A + "," + REPO_B,
    MCP_DISPATCH_TOKEN: "test-tok",
  };
  env.TASKS = makeDoBinding(TaskRecord, env);
  env.AUDIT = makeDoBinding(AuditRecord, env, { failWhen: failAuditWhen });
  env.MY_GITHUB_MCP = {
    fetch: async (req) => {
      if (mcpHandler) return mcpHandler(req);
      throw new Error("unexpected_mcp_call");
    },
  };
  return env;
}

test("P0-1: execution context envelope v1 inherits root correlation_id across parent -> child -> grandchild", () => {
  const root = createExecutionEnvelope({
    user: USER_A.userId,
    repo: REPO_A,
    ref: "main",
    taskId: "root-1",
    operation: "task.create",
    session: { id: "sess-1", authnMethod: "access" },
  });
  assert.equal(root.schema_version, 1);
  assert.equal(root.correlation_id, "corr-root-1");
  assert.equal(root.parent_task_id, null);
  assert.equal(root.user, "user-a");
  assert.equal(root.repo, REPO_A);
  assert.equal(root.ref, "main");
  assert.ok(root.request_id);
  assert.ok(root.created_at);
  assert.equal(root.policy.allowed, true);

  const child = createExecutionEnvelope({
    user: USER_A.userId,
    repo: REPO_A,
    ref: "main",
    taskId: "child-1",
    parentContext: root,
  });
  assert.equal(child.parent_task_id, "root-1");
  assert.equal(child.correlation_id, "corr-root-1");

  const grandChild = createExecutionEnvelope({
    user: USER_A.userId,
    repo: REPO_A,
    ref: "main",
    taskId: "grandchild-1",
    parentContext: child,
  });
  assert.equal(grandChild.parent_task_id, "child-1");
  assert.equal(grandChild.correlation_id, "corr-root-1");
  assert.equal(deriveCorrelationId({ taskId: "standalone" }), "corr-standalone");

  // Updating operation succeeds while preserving all immutable fields
  const updated = updateExecutionOperation(grandChild, "git.pr.merge");
  assert.equal(updated.operation, "git.pr.merge");
  assert.equal(updated.correlation_id, "corr-root-1");
  assert.equal(updated.parent_task_id, "child-1");
});

test("P0-1 & P0-3: startTask persists child correlation inheritance and TaskRecord DO blocks mutating immutable fields", async () => {
  const env = makeEnv();
  const fakeProvider = {
    provider: "groq",
    model: "openai/gpt-oss-120b",
    lastUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
    complete: async () => JSON.stringify({ steps: [{ id: "step-one", title: "Add note" }] }),
  };

  const r1 = await startTask("Create root task", REPO_A, env, USER_A, fakeProvider);
  assert.equal(r1.status, 202);
  const b1 = await r1.json();
  assert.equal(b1.correlationId, "corr-" + b1.taskId);
  assert.equal(b1.parentTaskId, null);

  const r2 = await startTask("Create child task", REPO_A, env, USER_A, fakeProvider, { parentTaskId: b1.taskId });
  assert.equal(r2.status, 202);
  const b2 = await r2.json();
  assert.equal(b2.parentTaskId, b1.taskId);
  assert.equal(b2.correlationId, b1.correlationId);

  const r3 = await startTask("Create grandchild task", REPO_A, env, USER_A, fakeProvider, { parentTaskId: b2.taskId });
  assert.equal(r3.status, 202);
  const b3 = await r3.json();
  assert.equal(b3.parentTaskId, b2.taskId);
  assert.equal(b3.correlationId, b1.correlationId);

  // Attempting to mutate immutable fields in TaskRecord DO is rejected with 409
  const childTask = await getTaskRecord(env, USER_A.userId, REPO_A, b2.taskId);
  for (const [field, badValue] of [
    ["parentTaskId", "evil-parent"],
    ["userId", "evil-user"],
    ["repo", REPO_B],
    ["ref", "evil-branch"],
    ["correlationId", "corr-forged"],
  ]) {
    await assert.rejects(
      () => updateTaskRecord(env, structuredClone(childTask), null, { [field]: badValue }),
      /immutable_context_field/
    );
  }
  assert.equal(assertImmutableTaskPatch(childTask, { parentTaskId: "x" }).ok, false);
  // Updating operation inside executionContext is allowed
  const nextCtx = updateExecutionOperation(childTask.executionContext, "git.branch");
  const okUpdated = await updateTaskRecord(env, structuredClone(childTask), null, { executionContext: nextCtx });
  assert.equal(okUpdated.executionContext.operation, "git.branch");
});

test("P0-2: event envelope overwrites forged fields and AuditRecord rolls history without dropping terminal events", async () => {
  const task = {
    taskId: "t-ev-1",
    userId: USER_A.userId,
    repo: REPO_A,
    ref: "main",
    parentTaskId: "parent-0",
    correlationId: "corr-parent-0",
  };
  const ev = buildEventEnvelope(task, "task.received", {
    event_id: "forged-id",
    eventId: "forged-id-2",
    task_id: "forged-task",
    taskId: "forged-task-2",
    correlation_id: "forged-corr",
    correlationId: "forged-corr-2",
    parent_task_id: "forged-parent",
    schema_version: 999,
    schemaVersion: "v999",
    type: "forged.type",
    occurred_at: "1999-01-01T00:00:00Z",
    timestamp: "1999-01-01T00:00:00Z",
    legitNote: "kept",
  });
  assert.equal(validateEvent(ev).ok, true);
  assert.notEqual(ev.event_id, "forged-id");
  assert.equal(ev.schema_version, 1);
  assert.equal(ev.task_id, "t-ev-1");
  assert.equal(ev.correlation_id, "corr-parent-0");
  assert.equal(ev.parent_task_id, "parent-0");
  assert.equal(ev.type, "task.received");
  assert.equal(ev.payload.legitNote, "kept");
  assert.equal(ev.payload.event_id, undefined);
  assert.equal(ev.payload.task_id, undefined);
  assert.equal(ev.payload.correlation_id, undefined);
  assert.equal(ev.payload.type, undefined);

  // Bounded rolling history preserves terminal events
  const env = makeEnv();
  const auditStub = env.AUDIT.get(env.AUDIT.idFromName(USER_A.userId + "\u0000" + REPO_A + "\u0000" + task.taskId));
  await auditStub.fetch("https://audit.internal/config/max-events", {
    method: "POST",
    body: JSON.stringify({ maxEvents: 4 }),
  });
  await auditFor(env, task).write(buildEventEnvelope(task, "task.delivered", { note: "terminal-keep" }));
  for (let i = 0; i < 6; i++) {
    await auditFor(env, task).write(buildEventEnvelope(task, "task.step.started", { step: i }));
  }
  const retained = await auditFor(env, task).read();
  assert.equal(retained.some((e) => e.type === "task.delivered"), true);
  assert.equal(retained.length <= 4, true);
});

test("P0-3: policy binding rejects missing user, bad repo/ref, denied decision, and scope mismatch", () => {
  assert.equal(isValidRepo(REPO_A), true);
  assert.equal(isValidRepo("../bad"), false);
  assert.equal(isValidRef("main"), true);
  assert.equal(isValidRef("code/task-123"), true);
  assert.equal(isValidRef("bad..ref"), false);
  assert.equal(isValidRef("bad ref"), false);

  const ctx = { user: "user-a", repo: REPO_A, ref: "main", task_id: "t1" };
  const allow = evaluatePolicy({
    principal: { tenantId: "user-a", userId: "user-a", actorId: "user-a", capabilitySet: ["git:write"], resourceScope: { tenantId: "user-a", projectId: REPO_A, resourceId: "t1" } },
    capability: "git:write",
    resource: { tenantId: "user-a", projectId: REPO_A, resourceId: "t1" },
  });
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "main", task: "t1" } }).ok, true);
  assert.equal(assertPolicyBinding({ context: { ...ctx, user: "" }, policyDecision: allow, scope: { principal: "", repo: REPO_A, ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: { ...ctx, repo: "bad" }, policyDecision: allow, scope: { principal: "user-a", repo: "bad", ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: { ...ctx, ref: "bad..ref" }, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "bad..ref", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-b", repo: REPO_A, ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_B, ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "other", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "main", task: "t2" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: { allowed: false, decision: "DENY", reason: "nope" }, scope: { principal: "user-a", repo: REPO_A, ref: "main", task: "t1" } }).ok, false);
});

test("P0-4, P0-5 & P0-7: cross-user/cross-repo isolation, pre-effect audit 503, post-effect partial recovery, and evidence ledger completeness", async () => {
  let mergeCalls = 0;
  let failAudit = true;

  const env = makeEnv({
    failAuditWhen: (_name, url) => failAudit && String(url).includes("/append"),
    mcpHandler: async (req) => {
      const rpc = await req.json();
      if (rpc.params.name === "merge_pr") {
        mergeCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: JSON.stringify({ merged: true, sha: "f".repeat(40) }) }] },
        });
      }
      throw new Error("unexpected_mcp:" + rpc.params.name);
    },
  });

  const task = {
    taskId: "t-p0-merge",
    userId: USER_A.userId,
    repo: REPO_A,
    ref: "main",
    parentTaskId: null,
    correlationId: "corr-t-p0-merge",
    auditState: "complete",
    status: "AWAITING_APPROVAL",
    version: 1,
    instruction: "Update docs",
    branch: "code/task-p0merge",
    headSha: "a".repeat(40),
    ci: { runId: 101, runUrl: "https://github.com/" + REPO_A + "/actions/runs/101", conclusion: "success" },
    pr: { number: 42, url: "https://github.com/" + REPO_A + "/pull/42" },
    diff: [{ path: "docs/p0.md", status: "added" }],
    steps: [{ id: "server-approval", status: "in_progress", source: "server" }],
  };
  await createTaskRecord(env, task);
  await registerCorrelationTask(env, task);

  // Cross-user and cross-repo isolation
  const crossUser = await readTask("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge?repo=" + encodeURIComponent(REPO_A)), env, USER_B);
  assert.equal(crossUser.status, 404);
  const crossRepo = await readTaskEvidence("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge/evidence?repo=" + encodeURIComponent(REPO_B)), env, USER_A);
  assert.equal(crossRepo.status, 404);

  // Pre-side-effect audit failure returns 503 with ZERO merge_pr side effect
  const preFail = await approveTask("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge/approve?repo=" + encodeURIComponent(REPO_A)), env, USER_A);
  assert.equal(preFail.status, 503);
  assert.equal(mergeCalls, 0);

  // Now fail ONLY terminal audit writes (allow pre-side-effect git.pr.merge.requested)
  failAudit = false;
  env.AUDIT = makeDoBinding(AuditRecord, env, {
    failWhen: (_name, url, init) => {
      if (!String(url).includes("/append")) return false;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      return body.type === "task.approved" || body.type === "git.pr.merged";
    },
  });
  await registerCorrelationTask(env, task);

  const partialRes = await approveTask("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge/approve?repo=" + encodeURIComponent(REPO_A)), env, USER_A);
  assert.equal(partialRes.status, 503);
  const partialBody = await partialRes.json();
  assert.equal(partialBody.error, "audit_partial");
  assert.equal(partialBody.status, "PARTIALLY_DELIVERED");
  assert.equal(partialBody.recoverable, true);
  assert.equal(mergeCalls, 1);

  // Incomplete / partial evidence query by task_id and correlation_id BOTH return 503
  const evPartialTask = await readTaskEvidence("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge/evidence?repo=" + encodeURIComponent(REPO_A)), env, USER_A);
  assert.equal(evPartialTask.status, 503);
  const evPartialCorr = await queryEvidence(new URL("https://v2/api/evidence?repo=" + encodeURIComponent(REPO_A) + "&correlationId=" + encodeURIComponent(task.correlationId)), env, USER_A);
  assert.equal(evPartialCorr.status, 503);

  // Restore AUDIT DO and recover
  env.AUDIT = makeDoBinding(AuditRecord, env);
  await registerCorrelationTask(env, task);
  const recRes = await recoverAudit("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge/audit/recover?repo=" + encodeURIComponent(REPO_A)), env, USER_A);
  assert.equal(recRes.status, 200);
  const recBody = await recRes.json();
  assert.equal(recBody.recovered, true);
  assert.equal(recBody.auditState, "complete");

  // Complete evidence query by task_id AND correlation_id BOTH return 200 with full fields
  const evOkTask = await readTaskEvidence("t-p0-merge", new URL("https://v2/api/tasks/t-p0-merge/evidence?repo=" + encodeURIComponent(REPO_A)), env, USER_A);
  assert.equal(evOkTask.status, 200);
  const evJson = await evOkTask.json();
  assert.equal(evJson.ledger.branch, "code/task-p0merge");
  assert.equal(evJson.ledger.head_sha, "a".repeat(40));
  assert.equal(evJson.ledger.verification_run.run_id, 101);
  assert.equal(evJson.ledger.pr.number, 42);
  assert.equal(evJson.ledger.merge_sha, "f".repeat(40));

  const evOkCorr = await queryEvidence(new URL("https://v2/api/evidence?repo=" + encodeURIComponent(REPO_A) + "&correlationId=" + encodeURIComponent(task.correlationId)), env, USER_A);
  assert.equal(evOkCorr.status, 200);

  // Pending / missing deploy version on code change returns 503
  const deployPending = {
    ...task,
    taskId: "t-p0-deploy-pending",
    correlationId: "corr-t-p0-deploy-pending",
    status: "DELIVERED",
    mergeSha: "f".repeat(40),
    needsDeploy: true,
    auditState: "complete",
    deployedVersionId: null,
  };
  await createTaskRecord(env, deployPending);
  const pendingRes = await readTaskEvidence("t-p0-deploy-pending", new URL("https://v2/api/tasks/t-p0-deploy-pending/evidence?repo=" + encodeURIComponent(REPO_A)), env, USER_A);
  assert.equal(pendingRes.status, 503);
  const pendingBody = await pendingRes.json();
  assert.deepEqual(pendingBody.completeness.missing, ["deploy_version"]);
});

test("P0-6: repository contains zero Feishu, Slack, cron, Telegram, Discord, or third-party agent placeholders", async () => {
  const forbidden = /\b(feishu|lark|slack|telegram|discord|dingtalk|wechat|cron|third[_ -]?party[_ -]?agent)\b/i;
  async function scan(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { await scan(full); continue; }
      const text = await readFile(full, "utf8");
      assert.doesNotMatch(text, forbidden, "Forbidden channel placeholder in " + full);
    }
  }
  await scan(new URL("../../src", import.meta.url).pathname);
  const wrangler = await readFile(new URL("../../wrangler.toml", import.meta.url), "utf8");
  assert.doesNotMatch(wrangler, forbidden);
  assert.doesNotMatch(wrangler, /\[triggers\]/i);
});
