import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, getTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { RUNNING_ROUTES, RUNNING_ROUTE_EXAMPLES, routeRunningMessage, scoreRunningRoutes } from "../../src/orchestrator/running-semantic-router.mjs";
import { handleRunningTaskMessage } from "../../src/orchestrator/running-message.mjs";

async function listTaskEvents(env, task, after = 0) { const r = await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task-record/events?after=" + after); return r.json(); }
const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };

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

test("semantic router exposes exactly six fixed routes with example utterance sets", () => {
  assert.deepEqual([...RUNNING_ROUTES], ["question", "correction", "cancel", "approval", "new_task", "chitchat"]);
  for (const r of RUNNING_ROUTES) {
    assert.ok(Array.isArray(RUNNING_ROUTE_EXAMPLES[r]) && RUNNING_ROUTE_EXAMPLES[r].length >= 4, "examples missing for " + r);
  }
});

test("semantic similarity routes progress, correction, cancel, approval, new_task and chitchat", async () => {
  const task = makeTask("sr-1");
  const cases = [
    ["现在做到哪一步了？", "question"],
    ["改一下方向，先别动 css，优先修移动端布局", "correction"],
    ["取消任务", "cancel"],
    ["删掉", "cancel"],
    ["另开一个新任务，帮我写一份部署文档", "new_task"],
    ["辛苦啦，谢谢你", "chitchat"],
  ];
  for (const [msg, expected] of cases) {
    const out = await routeRunningMessage({ message: msg, task });
    assert.equal(out.route, expected, msg + " expected " + expected + " got " + out.route);
  }
  const approvalTask = makeTask("sr-2", { pendingAction: { actionType: "mcp_write_approval", status: "pending" } });
  const appOut = scoreRunningRoutes({ message: "批准执行", task: approvalTask });
  assert.equal(appOut.top.route, "approval");
  assert.equal(appOut.decision, "approve");
});

test("new_task spawns an independent task without inheriting parent branch or context", async () => {
  const env = makeEnv();
  const task = makeTask("sr-origin");
  await createTaskRecord(env, task);
  let capturedOpts = null;
  const response = await handleRunningTaskMessage(
    { taskId: task.taskId, repo: REPO, message: "顺便另外开个新任务，帮我查一下 README 错别字" },
    env, USER, [],
    {
      startNewTask: async (instruction, repo, _env, _user, _provider, options) => {
        capturedOpts = { instruction, repo, options };
        return Response.json({ taskId: "spawned-999", repo, status: "CONTEXT_BOUND" }, { status: 202 });
      },
    }
  );
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.kind, "running_new_task");
  assert.equal(body.taskId, "spawned-999");
  assert.equal(body.originTaskId, "sr-origin");
  assert.equal(capturedOpts.options.parentTaskId, null);
  assert.equal(capturedOpts.options.rootThreadId, null);
  assert.equal(capturedOpts.options.ref, "");
  assert.equal(capturedOpts.options.skipReplayHistory, true);
  const origin = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(origin.status, "EXECUTING");
  const ev = await listTaskEvents(env, task, 0);
  assert.ok(ev.events.some((e) => e.type === "router.classified"));
  assert.ok(ev.events.some((e) => e.type === "task.spawned"));
});

test("model tie-break enforces strict 0.64 rejected vs 0.65 accepted boundary", async () => {
  const task = makeTask("sr-boundary");
  const rej = await routeRunningMessage({
    message: "在65",
    task,
    provider: { async complete() { return JSON.stringify({ route: "correction", confidence: 0.64 }); } },
  });
  assert.equal(rej.needsClarification, true);
  assert.equal(rej.route, null);
  assert.equal(rej.layer, "clarify");

  const acc = await routeRunningMessage({
    message: "在65",
    task,
    provider: { async complete() { return JSON.stringify({ route: "correction", confidence: 0.65 }); } },
  });
  assert.equal(acc.needsClarification, false);
  assert.equal(acc.route, "correction");
  assert.equal(acc.layer, "model_tiebreak");
  assert.equal(acc.confidence, 0.65);
});

test("low-confidence dynamic clarification changes with task context (no fixed template)", async () => {
  const env = makeEnv();
  const taskA = makeTask("sr-ctx-a", { instruction: "重写支付回调签名校验", steps: [{ id: "s1", title: "检查 webhook 签名逻辑", status: "in_progress" }] });
  const taskB = makeTask("sr-ctx-b", { instruction: "升级数据库迁移脚本", steps: [{ id: "s1", title: "校验 SQL 回滚脚本", status: "in_progress" }] });
  await createTaskRecord(env, taskA);
  await createTaskRecord(env, taskB);
  const capturedContexts = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init?.body || "{}");
    const lastUser = body.messages?.[body.messages.length - 1]?.content || "";
    if (lastUser.includes("semanticTopCandidates")) {
      return Response.json({ choices: [{ message: { content: JSON.stringify({ route: "question", confidence: 0.4 }) } }] });
    }
    capturedContexts.push(lastUser);
    const parsed = JSON.parse(lastUser || "{}");
    return Response.json({ choices: [{ message: { content: "关于「" + parsed.currentStep + "」，你指的是当前任务里的调整吗？" } }] });
  };
  try {
    const rA = await (await handleRunningTaskMessage({ taskId: taskA.taskId, repo: REPO, message: "在65" }, env, USER)).json();
    const rB = await (await handleRunningTaskMessage({ taskId: taskB.taskId, repo: REPO, message: "在65" }, env, USER)).json();
    assert.equal(rA.kind, "running_clarify");
    assert.equal(rB.kind, "running_clarify");
    assert.match(rA.reply, /webhook 签名逻辑/);
    assert.match(rB.reply, /SQL 回滚脚本/);
    assert.notEqual(rA.reply, rB.reply);
    assert.equal(capturedContexts.length, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});
