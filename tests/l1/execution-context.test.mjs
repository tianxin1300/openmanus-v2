import test from "node:test";
import assert from "node:assert/strict";
import {
  assertImmutableTaskPatch,
  bindExecutionContext,
  createExecutionEnvelope,
  deriveCorrelationId,
  updateExecutionOperation,
  validateExecutionContext,
} from "../../src/contracts/v1/execution-context.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, getTaskRecord, summarizeTask, updateTaskRecord } from "../../src/workflow/task-store.mjs";
import { handleChat, startTask } from "../../src/orchestrator/entry.mjs";
import { moveTask } from "../../src/orchestrator/tasks.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

function makeMemoryStorage() {
  const store = new Map();
  return {
    store,
    get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
    put: async (k, v) => { store.set(k, structuredClone(v)); },
    delete: async (k) => store.delete(k),
    setAlarm: async () => {},
  };
}

function makeTasksBinding(envRef) {
  const instances = new Map();
  const stateOf = (name) => {
    if (!instances.has(name)) {
      const storage = makeMemoryStorage();
      const instance = new TaskRecord({ storage }, envRef);
      instances.set(name, { storage, instance });
    }
    return instances.get(name);
  };
  return {
    instances,
    idFromName: (name) => name,
    get: (name) => ({
      fetch: (url, init) => {
        const req = url instanceof Request ? url : new Request(url, init);
        return stateOf(name).instance.fetch(req);
      },
    }),
  };
}

function makeEnv(repos = ["org-a/repo-a", "org-a/repo-b"]) {
  const env = {
    ...githubAppTestBindings(repos),
    AUDIT: { idFromName: (k) => k, get: () => ({ fetch: async () => Response.json({ ok: true }, { status: 201 }) }) },
  };
  env.TASKS = makeTasksBinding(env);
  return env;
}

const USER_A = { userId: "user-a", actorId: "user-a", actorType: "user", authnMethod: "cloudflare-access" };

test("client payload cannot replace server-authenticated identity", () => {
  const trusted = {
    principal: { tenantId: "tenant-a", userId: "user-a", actorId: "actor-a", actorType: "user", authnMethod: "cloudflare-access" },
    task: { projectId: "org/repo", taskId: "task-a", correlationId: "corr-a" },
    authorization: { policyDecisionId: "decision", capabilitySet: ["task:create"], resourceScope: { tenantId: "tenant-a", projectId: "org/repo", resourceId: "task-a" } },
    control: { deadline: "2030-01-01T00:00:00Z", budget: { steps: 10 }, idempotencyKey: "idem" },
    evidence: { traceId: "trace", eventId: "event", evidenceRefs: [] },
  };
  const forged = { tenantId: "evil", userId: "root", actorId: "admin" };
  const context = bindExecutionContext(trusted, forged);
  assert.equal(context.identity.userId, "user-a");
  assert.equal(context.identity.tenantId, "tenant-a");
  assert.equal(context.schema_version, 1);
  assert.equal(context.user, "user-a");
  assert.equal(context.repo, "org/repo");
  assert.equal(context.ref, "main");
  assert.equal(context.task_id, "task-a");
  assert.equal(context.correlation_id, "corr-a");
  assert.equal(validateExecutionContext(context).ok, true);
});

test("execution context envelope inherits root correlation_id and TaskRecord enforces immutability", async () => {
  const root = createExecutionEnvelope({
    user: USER_A.userId,
    repo: "org-a/repo-a",
    ref: "main",
    taskId: "root-1",
    operation: "task.create",
  });
  assert.equal(root.correlation_id, "corr-root-1");
  assert.equal(root.parent_task_id, null);

  const child = createExecutionEnvelope({
    user: USER_A.userId,
    repo: "org-a/repo-a",
    ref: "main",
    taskId: "child-1",
    parentContext: root,
  });
  assert.equal(child.parent_task_id, "root-1");
  assert.equal(child.correlation_id, "corr-root-1");

  const updated = updateExecutionOperation(child, "git.pr.merge");
  assert.equal(updated.operation, "git.pr.merge");
  assert.equal(updated.correlation_id, "corr-root-1");

  const env = makeEnv();
  const provider = {
    provider: "groq",
    model: "openai/gpt-oss-120b",
    lastUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
    complete: async () => JSON.stringify({ steps: [{ id: "step-one", title: "Add note" }] }),
  };

  const r1 = await startTask("Root task", "org-a/repo-a", env, USER_A, provider, { ref: "feat/x" });
  assert.equal(r1.status, 202);
  const b1 = await r1.json();
  assert.equal(b1.correlationId, "corr-" + b1.taskId);
  assert.equal(b1.ref, "feat/x");

  const r2 = await startTask("Child task", "org-a/repo-a", env, USER_A, provider, { parentTaskId: b1.taskId, ref: "feat/x" });
  assert.equal(r2.status, 202);
  const b2 = await r2.json();
  assert.equal(b2.parentTaskId, b1.taskId);
  assert.equal(b2.correlationId, b1.correlationId);

  const childTask = await getTaskRecord(env, USER_A.userId, "org-a/repo-a", b2.taskId);
  for (const [field, badValue] of [
    ["parentTaskId", "evil-parent"],
    ["userId", "evil-user"],
    ["repo", "org-a/repo-b"],
    ["ref", "evil-branch"],
    ["correlationId", "corr-forged"],
  ]) {
    await assert.rejects(
      () => updateTaskRecord(env, structuredClone(childTask), null, { [field]: badValue }),
      /immutable_context_field/
    );
  }
  assert.equal(assertImmutableTaskPatch(childTask, { parentTaskId: "x" }).ok, false);

  const okOp = await updateTaskRecord(env, structuredClone(childTask), null, {
    executionContext: updateExecutionOperation(childTask.executionContext, "git.branch"),
  });
  assert.equal(okOp.executionContext.operation, "git.branch");
});

test("priorThread upgrade preserves correlationId and moveTask rebuilds executionContext with targetRepo", async () => {
  const env = makeEnv(["org-a/repo-a", "org-a/repo-b"]);
  const provider = {
    provider: "groq",
    model: "openai/gpt-oss-120b",
    lastUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
    complete: async () => JSON.stringify({ steps: [{ id: "step-one", title: "Edit" }] }),
  };

  const priorThread = {
    taskId: "chat-thread-1",
    threadType: "chat",
    userId: USER_A.userId,
    repo: "org-a/repo-a",
    correlationId: "corr-chat-kept",
    status: "CHAT",
    version: 1,
    customTitle: "Prior title",
    pinned: true,
    enabledPlugins: ["get_file"],
    messages: [{ role: "user", content: "hi" }],
    attachments: [],
  };
  await createTaskRecord(env, priorThread);

  const started = await startTask("Upgrade to work", "org-a/repo-a", env, USER_A, provider, { priorThread });
  assert.equal(started.status, 202);
  const sBody = await started.json();
  assert.equal(sBody.correlationId, "corr-chat-kept");
  assert.equal(sBody.upgradedFromThreadId, "chat-thread-1");

  const movedRes = await moveTask(
    sBody.taskId,
    new Request("https://v2/api/tasks/" + sBody.taskId + "/move?repo=org-a%2Frepo-a", {
      method: "POST",
      body: JSON.stringify({ targetRepo: "org-a/repo-b" }),
    }),
    new URL("https://v2/api/tasks/" + sBody.taskId + "/move?repo=org-a%2Frepo-a"),
    env,
    USER_A
  );
  assert.equal(movedRes.status, 200);
  const movedBody = await movedRes.json();
  assert.equal(movedBody.task.repo, "org-a/repo-b");
  assert.equal(movedBody.task.movedFromRepo, "org-a/repo-a");
  assert.equal(movedBody.task.executionContext.repo, "org-a/repo-b");
  assert.equal(movedBody.task.executionContext.authorization.resourceScope.projectId, "org-a/repo-b");
  assert.equal(movedBody.task.executionContext.correlation_id, "corr-chat-kept");
});

test("legacy task records without schema_version, ref, parentTaskId, or correlationId read safely", async () => {
  const env = makeEnv(["org-a/repo-a"]);
  const legacyTask = {
    taskId: "legacy-1",
    userId: USER_A.userId,
    repo: "org-a/repo-a",
    status: "DELIVERED",
    version: 3,
    instruction: "Legacy task",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:05:00.000Z",
  };
  const key = USER_A.userId + "\u0000" + "org-a/repo-a" + "\u0000" + "legacy-1";
  const stub = env.TASKS.get(env.TASKS.idFromName(key));
  await stub.fetch("https://tasks.internal/upsert", { method: "POST", body: JSON.stringify(legacyTask) });

  const loaded = await getTaskRecord(env, USER_A.userId, "org-a/repo-a", "legacy-1");
  assert.equal(loaded.taskId, "legacy-1");
  assert.equal(loaded.ref, "main");
  assert.equal(loaded.parentTaskId, null);
  assert.equal(loaded.correlationId, deriveCorrelationId({ taskId: "legacy-1" }));
  assert.equal(loaded.auditState, "complete");

  const summary = summarizeTask(legacyTask);
  assert.equal(summary.ref, "main");
  assert.equal(summary.parentTaskId, null);
  assert.equal(summary.auditState, "complete");
});
