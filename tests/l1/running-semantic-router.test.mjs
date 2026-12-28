import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { inferApprovalDecision } from "../../src/orchestrator/running-semantic-router.mjs";
import { handleRunningTaskMessage as handleRunningEntry } from "../../src/orchestrator/running-message.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
const handleRunningTaskMessage = async (body, env, ...rest) => settleQueuedChat(env, await handleRunningEntry(body, env, ...rest));

async function listTaskEvents(env, task, after = 0) {
  const r = await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task-record/events?after=" + after);
  return r.json();
}
const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };
const SPECS = [{ name: "get_pr", description: "Get PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } }];

function makeEnv() {
  const envRef = { env: null };
  const objects = new Map();
  const TASKS = {
    idFromName: (key) => key,
    get(key) {
      if (!objects.has(key)) {
        const values = new Map();
        const state = { storage: {
          async get(name) { return values.has(name) ? structuredClone(values.get(name)) : undefined; },
          async put(name, value) { values.set(name, structuredClone(value)); },
          async list(opts = {}) {
            const prefix = opts.prefix || "";
            const entries = [...values.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
            return new Map(entries.map(([k, v]) => [k, structuredClone(v)]));
          },
          async setAlarm() {},
          async deleteAlarm() {},
        } };
        objects.set(key, { state, instance: null });
      }
      const entry = objects.get(key);
      return { fetch(input, init) {
        if (!entry.instance) entry.instance = new TaskRecord(entry.state, envRef.env);
        return entry.instance.fetch(input instanceof Request ? input : new Request(input, init));
      } };
    },
  };
  envRef.env = {
    ...githubAppTestBindings([REPO]),
    TASKS,
    AUDIT: { idFromName: (k) => k, get: () => ({ fetch: async () => Response.json({ ok: true }) }) },
    PROVIDER: "groq", GROQ_KEYS: "test-key", AI_MODEL: "openai/gpt-oss-120b",
  };
  return envRef.env;
}

function makeTask(taskId, extra = {}) {
  return {
    taskId, userId: USER.userId, repo: REPO, status: "EXECUTING", version: 1,
    instruction: "修复前端消息卡片样式",
    createdAt: new Date(Date.now() - 45000).toISOString(), updatedAt: new Date().toISOString(),
    branch: "code/router-fixture", turnMessageStartIndex: 0,
    messages: [{ role: "user", content: "修复前端消息卡片样式" }],
    steps: [
      { id: "branch", title: "创建工作分支", status: "completed", source: "server" },
      { id: "edit", title: "调整消息卡片 CSS", status: "in_progress", source: "model" },
    ],
    diff: [{ path: "frontend/styles/app.css", status: "modified" }],
    ...extra,
  };
}

test("inferApprovalDecision detects explicit approve and reject replies", () => {
  for (const msg of ["批准", "同意", "确认执行", "确认影响并执行", "approve", "confirm", "yes", "ok"]) {
    assert.equal(inferApprovalDecision(msg), "approve", msg);
  }
  for (const msg of ["拒绝", "不同意", "驳回", "不批准", "先不执行", "不要执行", "reject", "deny", "no"]) {
    assert.equal(inferApprovalDecision(msg), "reject", msg);
  }
  assert.equal(inferApprovalDecision("现在做到哪一步了？"), null);
  assert.equal(inferApprovalDecision("你好"), null);
});

test("task-bound follow-up always mounts tools and uses task context dynamically", async () => {
  const env = makeEnv();
  const taskA = makeTask("sr-ctx-a", { instruction: "重写支付回调签名校验", steps: [{ id: "s1", title: "检查 webhook 签名逻辑", status: "in_progress" }] });
  const taskB = makeTask("sr-ctx-b", { instruction: "升级数据库迁移脚本", steps: [{ id: "s1", title: "校验 SQL 回滚脚本", status: "in_progress" }] });
  await createTaskRecord(env, taskA);
  await createTaskRecord(env, taskB);
  const makeProvider = () => ({
    provider: "stub", model: "s",
    async completeDetailed(messages, opts) {
      assert.ok(Array.isArray(opts?.tools) && opts.tools.length >= 2);
      const sys = messages[0]?.content || "";
      const match = sys.match(/当前步骤「([^」]+)」/);
      return { text: "关于「" + (match?.[1] || "") + "」，你指的是当前任务里的调整吗？", tool_calls: [] };
    },
  });
  const rA = await (await handleRunningTaskMessage({ taskId: taskA.taskId, repo: REPO, message: "在65" }, env, USER, [], { provider: makeProvider(), listSpecs: async () => SPECS })).json();
  const rB = await (await handleRunningTaskMessage({ taskId: taskB.taskId, repo: REPO, message: "在65" }, env, USER, [], { provider: makeProvider(), listSpecs: async () => SPECS })).json();
  assert.equal(rA.toolsMounted, true);
  assert.equal(rB.toolsMounted, true);
  assert.match(rA.reply, /webhook 签名逻辑/);
  assert.match(rB.reply, /SQL 回滚脚本/);
  assert.notEqual(rA.reply, rB.reply);
  const evA = await listTaskEvents(env, taskA, 0);
  assert.equal(evA.events.some((e) => e.type === "tool.mounted"), false);
});
