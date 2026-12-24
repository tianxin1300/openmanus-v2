import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, getTaskRecord, listTaskRecords } from "../../src/workflow/task-store.mjs";
import { deleteTask } from "../../src/orchestrator/tasks.mjs";
import { auditFor } from "../../src/audit/index.mjs";

class MemoryStorage {
  constructor() { this.map = new Map(); this.alarm = null; }
  async get(k) { return this.map.has(k) ? structuredClone(this.map.get(k)) : undefined; }
  async put(k, v) { this.map.set(k, structuredClone(v)); }
  async delete(k) { return this.map.delete(k); }
  async list({ prefix = "" } = {}) {
    return new Map([...this.map.entries()].filter(([k]) => String(k).startsWith(prefix)));
  }
  async setAlarm(t) { this.alarm = t; }
  async deleteAlarm() { this.alarm = null; }
}

class MemoryNamespace {
  constructor(Factory) { this.Factory = Factory; this.objects = new Map(); }
  idFromName(name) { return name; }
  get(name) {
    if (!this.objects.has(name)) {
      const storage = new MemoryStorage();
      const instance = new this.Factory({ storage }, {});
      this.objects.set(name, { storage, instance });
    }
    const { instance } = this.objects.get(name);
    return { fetch: (input, init) => instance.fetch(new Request(input, init)) };
  }
}

async function withMockFetch(env, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = async (input, init) => env.GITHUB_APP_FETCH(input, init);
  try { return await fn(); } finally { globalThis.fetch = prev; }
}

function makeEnv(extra = {}) {
  const repo = "tianxin1300/openmanus-v2";
  return {
    ...githubAppTestBindings(),
    AUTH_ALLOWED_REPOS: repo,
    TASKS: new MemoryNamespace(TaskRecord),
    AUDIT: new MemoryNamespace(AuditRecord),
    ...extra,
  };
}

function makeUser(userId) {
  return { userId, tenantId: userId, actorId: userId, email: userId + "@example.com", actorType: "user", authnMethod: "cloudflare-access" };
}

test("deleteTask deletes own terminal task, removes index entry, and records task.deleted audit event", async () => {
  const env = makeEnv();
  const repo = "tianxin1300/openmanus-v2";
  const owner = makeUser("user-1");
  const task = {
    taskId: "del-ok-1",
    userId: owner.userId,
    repo,
    status: "DELIVERED",
    version: 1,
    instruction: "可删除的已完成任务",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await createTaskRecord(env, task);
  assert.equal((await listTaskRecords(env, owner.userId, repo)).length, 1);

  const res = await withMockFetch(env, () => deleteTask(task.taskId, new URL(`https://app.test/api/tasks/${task.taskId}?repo=${encodeURIComponent(repo)}`), env, owner));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.deleted, true);

  assert.equal(await getTaskRecord(env, owner.userId, repo, task.taskId), null);
  assert.equal((await listTaskRecords(env, owner.userId, repo)).length, 0);

  const events = await auditFor(env, task).read();
  assert.ok(events.some((ev) => ev.type === "task.deleted" && ev.taskId === task.taskId && ev.payload?.deletedBy === owner.userId));
});

test("deleteTask forbids deleting another user's task (404 ownership isolation)", async () => {
  const env = makeEnv();
  const repo = "tianxin1300/openmanus-v2";
  const owner = makeUser("user-1");
  const other = makeUser("user-2");
  const task = {
    taskId: "del-owner-1",
    userId: owner.userId,
    repo,
    status: "DELIVERED",
    version: 1,
    instruction: "owner task",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await createTaskRecord(env, task);

  const res = await withMockFetch(env, () => deleteTask(task.taskId, new URL(`https://app.test/api/tasks/${task.taskId}?repo=${encodeURIComponent(repo)}`), env, other));
  assert.equal(res.status, 404);
  assert.ok(await getTaskRecord(env, owner.userId, repo, task.taskId));
  assert.equal((await listTaskRecords(env, owner.userId, repo)).length, 1);
});

test("deleteTask blocks running task deletion with 409 task_running_not_deletable", async () => {
  const env = makeEnv();
  const repo = "tianxin1300/openmanus-v2";
  const owner = makeUser("user-1");
  for (const status of ["RECEIVED", "PLANNED", "EXECUTING", "VERIFYING"]) {
    const taskId = "del-run-" + status.toLowerCase();
    await createTaskRecord(env, {
      taskId, userId: owner.userId, repo, status, version: 1, instruction: "running",
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const res = await withMockFetch(env, () => deleteTask(taskId, new URL(`https://app.test/api/tasks/${taskId}?repo=${encodeURIComponent(repo)}`), env, owner));
    assert.equal(res.status, 409, status + " must return 409");
    const body = await res.json();
    assert.equal(body.error, "task_running_not_deletable");
    assert.ok(await getTaskRecord(env, owner.userId, repo, taskId));
  }
});

test("deleteTask fails closed when audit write fails (503) without removing task or index", async () => {
  const repo = "tianxin1300/openmanus-v2";
  const owner = makeUser("user-1");
  const failingAudit = {
    idFromName: (n) => n,
    get: () => ({ fetch: async () => new Response("boom", { status: 500 }) }),
  };
  const env = makeEnv({ AUDIT: failingAudit });
  const task = {
    taskId: "del-audit-fail",
    userId: owner.userId,
    repo,
    status: "DELIVERED",
    version: 1,
    instruction: "audit down",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await createTaskRecord(env, task);
  const res = await withMockFetch(env, () => deleteTask(task.taskId, new URL(`https://app.test/api/tasks/${task.taskId}?repo=${encodeURIComponent(repo)}`), env, owner));
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, "audit_unavailable");
  assert.ok(await getTaskRecord(env, owner.userId, repo, task.taskId));
  assert.equal((await listTaskRecords(env, owner.userId, repo)).length, 1);
});

test("Chinese menu i18n contains no English labels and homeView supports instant cache removal", async () => {
  const i18nJs = await readFile(new URL("../../frontend/js/i18n.mjs", import.meta.url), "utf8");
  const zhBlock = i18nJs.slice(i18nJs.indexOf("zh: {"), i18nJs.indexOf("en: {"));
  for (const english of ["Rename", "Pin", "Unpin", "Mark Unread", "Mark Read", "Archive", "Unarchive", "Move to Group", "Copy", "Plugins", "Delete"]) {
    assert.ok(!zhBlock.includes('"' + english + '"'), "Chinese copy must not leak English label: " + english);
  }
  const homeJs = await readFile(new URL("../../frontend/js/home.mjs", import.meta.url), "utf8");
  assert.ok(homeJs.includes("removeTaskCache("), "home.mjs must expose removeTaskCache to prevent ghost rows");
  const appJs = await readFile(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");
  assert.ok(appJs.includes("homeView.removeTaskCache("), "app.mjs must call removeTaskCache on delete");
  const sheetJs = await readFile(new URL("../../frontend/js/item-sheet.mjs", import.meta.url), "utf8");
  assert.ok(!sheetJs.includes("window.confirm"), "must use in-app confirmation modal instead of window.confirm");
});
