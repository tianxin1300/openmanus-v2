import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, getTaskRecord } from "../../src/workflow/task-store.mjs";
import { handleRunningTaskMessage } from "../../src/orchestrator/running-message.mjs";
import { corrections } from "../../src/orchestrator/runner.mjs";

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
          async setAlarm() {},
          async deleteAlarm() {},
        } };
        objects.set(key, { state, instance: null });
      }
      const entry = objects.get(key);
      return { fetch(input, init) {
        if (!entry.instance) entry.instance = new TaskRecord(entry.state, envRef.env);
        const request = input instanceof Request ? input : new Request(input, init);
        return entry.instance.fetch(request);
      } };
    },
  };
  envRef.env = {
    ...githubAppTestBindings(["tianxin1300/openmanus-v2"]),
    TASKS,
    AUDIT: { idFromName: (key) => key, get: () => ({ fetch: async () => Response.json({ ok: true }) }) },
    PROVIDER: "groq",
    GROQ_KEYS: "test-key-one,test-key-two",
    AI_MODEL: "openai/gpt-oss-120b",
  };
  return envRef.env;
}

async function withMockProviderReply(reply, fn) {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: reply }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    return await fn();
  } finally {
    globalThis.fetch = previousFetch;
  }
}

function makeTask(taskId) {
  return {
    taskId, userId: "user-1", repo: "tianxin1300/openmanus-v2",
    status: "EXECUTING", version: 1, instruction: "修复任务执行期间的消息分类",
    createdAt: new Date(Date.now() - 90000).toISOString(), updatedAt: new Date().toISOString(),
    branch: "code/running-fixture", turnMessageStartIndex: 0,
    messages: [{ role: "user", content: "修复任务执行期间的消息分类" }],
    steps: [
      { id: "server-branch", title: "创建工作分支", status: "completed", source: "server" },
      { id: "write-code", title: "修改消息分类", status: "in_progress", source: "model" },
      { id: "server-verification", title: "验证改动", status: "pending", source: "server" },
    ],
    diff: [{ path: "docs/kept.md", status: "modified" }],
  };
}

const user = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };

test("three running questions receive answers and do not enter task corrections", async () => {
  const env = makeEnv();
  const task = makeTask("running-questions-0001");
  await createTaskRecord(env, task);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    choices: [{ message: { content: "你问的是当前改造的执行情况。现在正在修改消息分类，随后会运行测试。" } }],
  });
  try {
    for (const message of ["？", "什么意思？", "现在做到哪一步了？"]) {
      const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message }, env, user);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.kind, "running_chat");
      assert.match(result.reply, /正在修改消息分类/);
      assert.match(result.reply, /第 \d+\/\d+ 步/);
      assert.match(result.reply, /目前在等/);
      assert.match(result.reply, /已耗时/);
      assert.ok(result.progress.elapsedSeconds >= 0);
    }
    const saved = await getTaskRecord(env, user.userId, task.repo, task.taskId);
    assert.equal(saved.messages.length, 1);
    assert.equal(saved.version, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicit correction is injected into the next execution context, not acknowledged with a fixed receipt", async () => {
  const env = makeEnv();
  const task = makeTask("running-correction-0001");
  await createTaskRecord(env, task);
  const response = await handleRunningTaskMessage({
    taskId: task.taskId, repo: task.repo, message: "补充失败重试测试，并在下一步验证超时分支",
  }, env, user);
  assert.equal(response.status, 202);
  const result = await response.json();
  assert.equal(result.kind, "running_correction");
  assert.match(result.reply, /补充失败重试测试/);
  const saved = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  assert.equal(saved.messages.length, 2);
  assert.match(corrections(saved), /补充失败重试测试，并在下一步验证超时分支/);
});

test("bare delete cancels the running task and reports file disposition", async () => {
  const env = makeEnv();
  const task = makeTask("running-delete-0001");
  await createTaskRecord(env, task);
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "删掉" }, env, user);
  const result = await response.json();
  assert.equal(result.kind, "running_cancelled");
  assert.equal(result.status, "CANCELLED");
  assert.equal(result.route, "cancel");
  assert.match(result.reply, /docs\/kept\.md/);
  assert.match(result.reply, /保留/);
  const saved = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  assert.equal(saved.status, "CANCELLED");
  assert.equal(saved.messages.length, 1);
});

test("pasted commands ask what to do and do not alter the running task", async () => {
  const env = makeEnv();
  const task = makeTask("running-command-0001");
  await createTaskRecord(env, task);
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "git status" }, env, user);
  const result = await response.json();
  assert.equal(result.kind, "running_clarify");
  assert.match(result.reply, /解释|执行/);
  const saved = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  assert.equal(saved.messages.length, 1);
  assert.equal(saved.status, "EXECUTING");
  assert.equal(saved.pendingAction.actionType, "command_confirmation");
});

test("cancellation reports completed work and preserves already-written files on the branch", async () => {
  const env = makeEnv();
  const task = makeTask("running-cancel-0001");
  await createTaskRecord(env, task);
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "取消" }, env, user);
  const result = await response.json();
  assert.equal(result.kind, "running_cancelled");
  assert.equal(result.status, "CANCELLED");
  assert.match(result.reply, /docs\/kept\.md/);
  assert.match(result.reply, /保留/);
  const saved = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  assert.equal(saved.status, "CANCELLED");
});

test("cancelling while a command is awaiting confirmation cancels the entire running task", async () => {
  const env = makeEnv();
  const task = makeTask("running-command-cancel-0001");
  await createTaskRecord(env, task);
  await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "git status" }, env, user);
  const before = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  assert.equal(before.pendingAction?.actionType, "command_confirmation");
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "取消" }, env, user);
  const result = await response.json();
  assert.equal(result.kind, "running_cancelled");
  assert.equal(result.status, "CANCELLED");
  const after = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  assert.equal(after.status, "CANCELLED");
  assert.equal(after.pendingAction, null);
});

test("dangerous workspace commands require an explicit second confirmation", async () => {
  const env = makeEnv();
  const task = makeTask("running-command-confirm-0001");
  await createTaskRecord(env, task);
  await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "mv build build.old" }, env, user);
  const before = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "执行" }, env, user);
  const result = await response.json();
  assert.equal(result.kind, "running_clarify");
  assert.match(result.reply, /确认影响并执行/);
  const after = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  assert.equal(after.status, "EXECUTING");
  assert.equal(after.messages.length, before.messages.length);
  assert.equal(after.pendingAction.actionType, "command_confirmation");
  assert.equal(after.pendingAction.impactConfirmed, true);
});

test("confirmed command handler delegates to the shared workspace executor and returns runner output", async () => {
  const source = await readFile(new URL("../../src/orchestrator/running-message.mjs", import.meta.url), "utf8");
  const executor = await readFile(new URL("../../src/orchestrator/command-execution.mjs", import.meta.url), "utf8");
  assert.match(source, /executeConfirmedCommand/);
  assert.match(executor, /executeWorkspaceTool\(/);
  assert.match(executor, /toolName: "workspace_exec"/);
  assert.match(executor, /args: \{ commands: \[command\] \}/);
  assert.match(executor, /execution\.logs/);
  assert.match(executor, /execution\.run_url/);
  assert.doesNotMatch(source, /buildCommandExecutionUnavailableReply/);
  assert.doesNotMatch(source, /暂时无法解释这条命令|我没有把这条消息加入任务|我还不能确定你的意思|没有运行这条命令/);
});

test("explaining a pasted command answers in chat without changing the running task", async () => {
  const env = makeEnv();
  const task = makeTask("running-command-explain-0001");
  await createTaskRecord(env, task);
  await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "git status" }, env, user);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    choices: [{ message: { content: "git status 会显示当前分支、工作区改动和暂存区状态。" } }],
  });
  try {
    const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "解释" }, env, user);
    const result = await response.json();
    assert.equal(result.kind, "running_chat");
    assert.match(result.reply, /当前分支/);
    const saved = await getTaskRecord(env, user.userId, task.repo, task.taskId);
    assert.equal(saved.status, "EXECUTING");
    assert.equal(saved.messages.length, 1);
    assert.equal(saved.pendingAction?.actionType, "command_confirmation");
    assert.equal(result.pendingAction?.actionType, "command_confirmation");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("verification-stage correction is answered honestly and is not appended to the task", async () => {
  const env = makeEnv();
  const task = { ...makeTask("running-verifying-correction-0001"), status: "VERIFYING", headSha: "a".repeat(40) };
  await createTaskRecord(env, task);
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "下一章补充风险分析" }, env, user);
  const result = await response.json();
  assert.equal(result.kind, "running_chat");
  assert.match(result.reply, /不会再注入当前任务/);
  const saved = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  assert.equal(saved.messages.length, task.messages.length);
  assert.equal(saved.latestCorrectionAt, undefined);
});

test("a concrete single-file deletion is injected without asking the user to repeat the target", async () => {
  const env = makeEnv();
  const task = makeTask("running-delete-file-0001");
  await createTaskRecord(env, task);
  const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "删除 docs/old.md" }, env, user);
  const result = await response.json();
  assert.equal(result.kind, "running_correction");
  const saved = await getTaskRecord(env, user.userId, task.repo, task.taskId);
  assert.equal(saved.messages.length, 2);
  assert.match(corrections(saved), /删除 docs\/old\.md/);
});

test("a short repository or PR reference asks for context without changing the task", async () => {
  await withMockProviderReply("你指的是当前任务关联的 PR，还是另一个 PR？请提供编号或链接。", async () => {
    const env = makeEnv();
    const task = makeTask("running-pr-ref-0001");
    await createTaskRecord(env, task);
    const response = await handleRunningTaskMessage({ taskId: task.taskId, repo: task.repo, message: "在65" }, env, user);
    const result = await response.json();
    assert.equal(result.kind, "running_clarify");
    assert.match(result.reply, /当前任务关联的 PR/);
    const saved = await getTaskRecord(env, user.userId, task.repo, task.taskId);
    assert.equal(saved.messages.length, 1);
    assert.equal(saved.status, "EXECUTING");
  });
});
