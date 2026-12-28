import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, getTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { handleRunningTaskMessage as handleRunningEntry } from "../../src/orchestrator/running-message.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
const handleRunningTaskMessage = async (body, env, ...rest) => settleQueuedChat(env, await handleRunningEntry(body, env, ...rest));

const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };
const SPECS = [
  { name: "get_pr", description: "Get PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "close_pr", description: "Close PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "delete_branch", description: "Delete branch", inputSchema: { type: "object", properties: { repo: { type: "string" }, branch: { type: "string" } } } },
];

function makeEnv() {
  const envRef = { env: null };
  const objects = new Map();
  const TASKS = {
    idFromName: (key) => key,
    get(key) {
      if (!objects.has(key)) {
        const values = new Map();
        const state = {
          storage: {
            async get(name) { return values.has(name) ? structuredClone(values.get(name)) : undefined; },
            async put(name, value) { values.set(name, structuredClone(value)); },
            async list(opts = {}) {
              const prefix = opts.prefix || "";
              const entries = [...values.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
              return new Map(entries.map(([k, v]) => [k, structuredClone(v)]));
            },
            async setAlarm() {},
            async deleteAlarm() {},
          },
        };
        objects.set(key, { state, instance: null });
      }
      const entry = objects.get(key);
      return {
        fetch(input, init) {
          if (!entry.instance) entry.instance = new TaskRecord(entry.state, envRef.env);
          const request = input instanceof Request ? input : new Request(input, init);
          return entry.instance.fetch(request);
        },
      };
    },
  };
  envRef.env = {
    ...githubAppTestBindings([REPO]),
    TASKS,
    AUDIT: { idFromName: (k) => k, get: () => ({ fetch: async () => Response.json({ ok: true }) }) },
    PROVIDER: "groq", GROQ_KEYS: "test-key-one", AI_MODEL: "openai/gpt-oss-120b",
  };
  return envRef.env;
}

function makeTask(taskId, extra = {}) {
  return {
    taskId, userId: USER.userId, repo: REPO,
    status: "EXECUTING", version: 1, instruction: "修复任务执行期间的消息路由",
    createdAt: new Date(Date.now() - 90000).toISOString(), updatedAt: new Date().toISOString(),
    branch: "code/running-fixture", turnMessageStartIndex: 0,
    messages: [{ role: "user", content: "修复任务执行期间的消息路由" }],
    steps: [
      { id: "server-branch", title: "创建工作分支", status: "completed", source: "server" },
      { id: "write-code", title: "修改消息路由", status: "in_progress", source: "model" },
    ],
    diff: [{ path: "docs/kept.md", status: "modified" }],
    ...extra,
  };
}

async function listEvents(env, task) {
  const res = await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task-record/events?after=0");
  return (await res.json()).events || [];
}

test("task-bound questions enter unified tool loop with all tools mounted", async () => {
  const env = makeEnv();
  const task = makeTask("running-questions-0001");
  await createTaskRecord(env, task);
  let capturedTools = [];
  const provider = {
    provider: "stub", model: "s",
    async completeDetailed(_msgs, opts) {
      capturedTools = opts?.tools || [];
      return { text: "当前正在修改消息路由，随后会运行测试。", tool_calls: [] };
    },
  };
  const response = await handleRunningTaskMessage(
    { taskId: task.taskId, repo: REPO, message: "现在做到哪一步了？" },
    env, USER, [], { provider, listSpecs: async () => SPECS }
  );
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.toolsMounted, true);
  assert.equal(result.toolCount, SPECS.length + 1);
  assert.ok(capturedTools.some((t) => t.name === "workspace_exec"));
  assert.ok(capturedTools.some((t) => t.name === "get_pr"));
  assert.match(result.reply, /修改消息路由/);
  assert.equal(result.status, "EXECUTING");
});

test("bare cancel stops active task and preserves files on branch", async () => {
  const env = makeEnv();
  const task = makeTask("running-cancel-0001");
  await createTaskRecord(env, task);
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: REPO, message: "取消" }, env, USER);
  const result = await response.json();
  assert.equal(result.kind, "running_cancelled");
  assert.equal(result.status, "CANCELLED");
  assert.match(result.reply, /docs\/kept\.md/);
  assert.match(result.reply, /保留/);
});

test("cancelling while a command is awaiting confirmation cancels the entire running task", async () => {
  const env = makeEnv();
  const task = makeTask("running-command-cancel-0001", {
    pendingAction: { actionId: "p-1", actionType: "command_confirmation", status: "pending", knownParams: { command: "mv build build.old", repo: REPO } },
  });
  await createTaskRecord(env, task);
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: REPO, message: "取消" }, env, USER);
  const result = await response.json();
  assert.equal(result.kind, "running_cancelled");
  assert.equal(result.status, "CANCELLED");
  const after = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(after.pendingAction, null);
});

test("pasted read-only command executes directly via workspace_exec without template clarification", async () => {
  const env = makeEnv();
  const task = makeTask("running-cmd-direct-0001");
  await createTaskRecord(env, task);
  let turn = 0;
  let execArgs = null;
  const provider = {
    provider: "stub", model: "s",
    async completeDetailed() {
      turn += 1;
      if (turn === 1) return { text: "", tool_calls: [{ id: "cmd-1", name: "workspace_exec", arguments: { commands: ["git status"] } }] };
      return { text: "命令输出显示当前工作区干净。", tool_calls: [] };
    },
  };
  const response = await handleRunningTaskMessage(
    { taskId: task.taskId, repo: REPO, message: "git status" },
    env, USER, [],
    {
      provider,
      listSpecs: async () => SPECS,
      executeWorkspace: async ({ args }) => {
        execArgs = args;
        return { ok: true, status: "completed", logs: ["nothing to commit, working tree clean"] };
      },
    }
  );
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.toolsMounted, true);
  assert.deepEqual(execArgs, { commands: ["git status"] });
  assert.equal(result.awaitingToolApproval, undefined);
  const events = await listEvents(env, task);
  assert.ok(events.some((e) => e.type === "command.finished" && e.data?.exitCode === 0));
});

test("existing high-impact command confirmation still requires second confirmation", async () => {
  const env = makeEnv();
  const task = makeTask("running-command-confirm-0001", {
    pendingAction: { actionId: "p-2", actionType: "command_confirmation", status: "pending", knownParams: { command: "mv build build.old", repo: REPO } },
  });
  await createTaskRecord(env, task);
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: REPO, message: "执行" }, env, USER);
  const result = await response.json();
  assert.equal(result.kind, "running_clarify");
  assert.match(result.reply, /确认影响并执行/);
  const after = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(after.pendingAction.impactConfirmed, true);
});

test("confirmed command handler delegates to the shared workspace executor and removes template hijack", async () => {
  const source = await readFile(new URL("../../src/orchestrator/running-message.mjs", import.meta.url), "utf8");
  const executor = await readFile(new URL("../../src/orchestrator/command-execution.mjs", import.meta.url), "utf8");
  assert.match(source, /queueApprovedExecutionPatch/);
  assert.match(source, /enqueueChatTurn/); // task turns enqueue; alarm advances the loop
  assert.doesNotMatch(source, /looksLikePastedCommand/);
  assert.doesNotMatch(source, /buildCommandConfirmationQuestion/);
  assert.match(executor, /executeWorkspace = executeWorkspaceTool/);
  assert.match(executor, /toolName: "workspace_exec"/);
});

test("explaining an existing pending command answers without altering task state", async () => {
  const env = makeEnv();
  const task = makeTask("running-command-explain-0001", {
    pendingAction: { actionId: "p-3", actionType: "command_confirmation", status: "pending", knownParams: { command: "mv build build.old", repo: REPO } },
  });
  await createTaskRecord(env, task);
  const provider = {
    provider: "stub", model: "s",
    async complete() { return "mv build build.old 会将 build 目录重命名为 build.old。"; },
  };
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: REPO, message: "解释" }, env, USER, [], { provider });
  const result = await response.json();
  assert.equal(result.kind, "running_chat");
  assert.match(result.reply, /重命名/);
  const saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(saved.pendingAction?.actionType, "command_confirmation");
});

test("ambiguous task-bound message enters tool loop and lets model ask natural clarification", async () => {
  const env = makeEnv();
  const task = makeTask("running-pr-ref-0001");
  await createTaskRecord(env, task);
  const provider = {
    provider: "stub", model: "s",
    async completeDetailed() { return { text: "你指的是当前任务关联的 PR，还是另一个 PR？", tool_calls: [] }; },
  };
  const response = await handleRunningTaskMessage(
    { taskId: task.taskId, repo: REPO, message: "在65" },
    env, USER, [], { provider, listSpecs: async () => SPECS }
  );
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.toolsMounted, true);
  assert.match(result.reply, /当前任务关联的 PR/);
});
