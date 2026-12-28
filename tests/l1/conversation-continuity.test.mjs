import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractPrNumberHint,
  resolveAncestorContext,
  buildContinuityPromptBlock,
} from "../../src/orchestrator/continuity.mjs";
import { handleChat as handleChatEntry, startTask } from "../../src/orchestrator/entry.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
const handleChat = async (req, env, ...rest) => settleQueuedChat(env, await handleChatEntry(req, env, ...rest));
import { handleChatTurn } from "../../src/orchestrator/chat-turn.mjs";
import { locateFileAcrossCandidates } from "../../src/tools/github.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { isTerminalStatus } from "../../frontend/js/progress.mjs";
import { createTaskRecord, getTaskRecord, listTaskRecords } from "../../src/workflow/task-store.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");


const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access", email: "owner@example.com" };
const REPO = "org-a/repo-a";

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
      instances.set(name, { storage, instance: new TaskRecord({ storage }, envRef) });
    }
    return instances.get(name);
  };
  return {
    idFromName: (name) => name,
    get: (name) => ({ fetch: (input, init) => stateOf(name).instance.fetch(input instanceof Request ? input : new Request(input, init)) }),
  };
}

function makeAuditBinding() {
  const logs = new Map();
  return {
    idFromName: (name) => name,
    get: (name) => ({
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const p = new URL(req.url).pathname;
        if (!logs.has(name)) logs.set(name, []);
        if (p.endsWith("/append")) { const ev = await req.json(); logs.get(name).push(ev); return Response.json({ ok: true, seq: logs.get(name).length }); }
        if (p.endsWith("/events")) return Response.json({ events: logs.get(name) });
        return Response.json({ ok: true });
      },
    }),
  };
}

function makeEnv(extra = {}) {
  const env = { ...githubAppTestBindings([REPO]), ...extra };
  env.TASKS = makeTasksBinding(env);
  env.AUDIT = makeAuditBinding();
  return env;
}

function rpcOk(id, obj) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj) }] } }), { status: 200, headers: { "content-type": "application/json" } });
}

test("extractPrNumberHint disambiguates '在65' as PR #65 when conversation has associated PR", () => {
  assert.equal(extractPrNumberHint("在65把 thesis.md 删掉", [65]), 65);
  assert.equal(extractPrNumberHint("帮我看下 PR #65", [42]), 65);
  assert.equal(extractPrNumberHint("修改第 65 行", [65]), 65);
  assert.equal(extractPrNumberHint("删掉第65行", []), null);
  assert.equal(extractPrNumberHint("在65删掉", []), 65);
});

test("first-turn GitHub validation failure keeps the pre-created conversation and failed message", async () => {
  const env = makeEnv();
  env.GITHUB_APP_FETCH = async () => Response.json({ message: "Installation unavailable" }, { status: 503 });
  const conversationId = "chat-00000000-0000-4000-8000-000000000123";
  const response = await handleChatTurn(new Request("https://v2.example.com/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "首条消息", repo: REPO, conversationId, threadId: conversationId, turnId: "00000000-0000-4000-8000-000000000123" }),
  }), env, USER);
  assert.equal(response.status, 503);
  const record = await getTaskRecord(env, USER.userId, REPO, conversationId);
  assert.ok(record, "conversation record must exist before installation validation");
  assert.deepEqual(record.messages.map((item) => item.role), ["user", "assistant"]);
  assert.equal(record.messages[0].content, "首条消息");
});

test("regression: create thesis.md -> clarify turn -> delete keeps same rootThreadId and inherits parent branch", async () => {
  const env = makeEnv({ GROQ_API_KEY: "fixture-" + "cont" });
  const now = new Date().toISOString();
  // Round 1: work task created thesis.md on code/task-29a2b7674897 (open PR #65)
  await createTaskRecord(env, {
    taskId: "task-29a2b7674897",
    rootThreadId: "thread-thesis-1",
    threadType: "work",
    userId: USER.userId,
    repo: REPO,
    ref: "main",
    branch: "code/task-29a2b7674897",
    headSha: "1".repeat(40),
    diff: [{ path: "docs/thesis.md", status: "added", before: "", after: "# Thesis\n" }],
    pr: { number: 65, url: "https://example.com/pr/65", merged: false },
    status: "AWAITING_APPROVAL",
    version: 1,
    instruction: "新建 thesis.md",
    messages: [{ role: "user", content: "新建 thesis.md" }],
    attachments: [],
    steps: [],
    correlationId: "corr-thesis",
    createdAt: now,
    updatedAt: now,
  });

  const specs = [
    { name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
    { name: "delete_file", description: "Delete file", inputSchema: { type: "object", properties: { repo: { type: "string" }, path: { type: "string" } } } },
  ];
  const r2 = await handleChat(new Request("https://v2.example.com/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "在65看下这个，怎么处理合适？",
      repo: REPO,
      threadId: "task-29a2b7674897",
      parentTaskId: "task-29a2b7674897",
    }),
  }), env, USER, {
    listSpecs: async () => specs,
    provider: { provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" }, async completeDetailed() { return { text: "PR #65 当前有 docs/thesis.md，你想保留还是修改？", tool_calls: [] }; } },
  });
  assert.equal(r2.status, 200);
  const d2 = await r2.json();
  assert.equal(d2.kind, "chat");
  assert.equal(d2.rootThreadId, "thread-thesis-1");
  assert.equal(d2.boundBranch, "code/task-29a2b7674897");
  assert.equal(d2.boundPr?.number, 65);
  assert.equal(d2.branchState, "unmerged_branch");

  const r3 = await handleChat(new Request("https://v2.example.com/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "是的，删掉",
      repo: REPO,
      threadId: d2.threadId,
    }),
  }), env, USER, {
    listSpecs: async () => specs,
    provider: { provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" }, async completeDetailed() { return { text: "", tool_calls: [{ id: "tc-d", name: "delete_file", arguments: { repo: REPO, path: "docs/thesis.md", branch: "code/task-29a2b7674897" } }] }; } },
  });
  assert.equal(r3.status, 200);
  const d3 = await r3.json();
  assert.equal(d3.awaitingToolApproval, true);
  assert.equal(d3.approvalCard?.toolName, "delete_file");
  assert.equal(d3.threadId, d2.threadId);
  assert.equal(d3.task.taskId, d2.task.taskId);
  assert.equal(d3.rootThreadId, "thread-thesis-1");
  assert.equal(d3.task.status, "AWAITING_APPROVAL");
  assert.equal((await listTaskRecords(env, USER.userId, REPO)).length, 1, "no child work task is created while approval is pending");
});

test("3-state branch resolution: merged PR resolves to latest main even after ancestor branch deleted", async () => {
  const env = makeEnv();
  const now = new Date().toISOString();
  await createTaskRecord(env, {
    taskId: "task-merged-1",
    rootThreadId: "thread-m1",
    threadType: "work",
    userId: USER.userId,
    repo: REPO,
    ref: "main",
    branch: "code/task-merged-1",
    mergeSha: "9".repeat(40),
    diff: [{ path: "docs/thesis.md", status: "added" }],
    pr: { number: 65, url: "https://example.com/pr/65", merged: true },
    status: "DELIVERED",
    version: 1,
    instruction: "建 thesis.md",
    messages: [{ role: "user", content: "建 thesis.md" }],
    attachments: [],
    steps: [],
    correlationId: "corr-m1",
    createdAt: now,
    updatedAt: now,
  });
  // Insert a chat turn between merged task and next follow-up
  await createTaskRecord(env, {
    taskId: "chat-mid-1",
    threadType: "chat",
    parentTaskId: "task-merged-1",
    userId: USER.userId,
    repo: REPO,
    ref: "main",
    status: "CHAT",
    version: 1,
    instruction: "确认合并",
    messages: [{ role: "user", content: "合并了吗？" }, { role: "assistant", content: "已合并 PR #65" }],
    attachments: [],
    steps: [],
    diff: [],
    branch: null,
    pr: null,
    correlationId: "corr-m1",
    createdAt: now,
    updatedAt: now,
  });

  const provider = { provider: "fake", model: "fake-1", complete: async () => JSON.stringify({ steps: [{ id: "del-thesis", title: "删除 docs/thesis.md" }] }) };
  const res = await startTask("删掉 thesis.md", REPO, env, USER, provider, { parentTaskId: "chat-mid-1" });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.rootThreadId, "thread-m1");
  assert.equal(body.branchState, "merged_main");
  assert.equal(body.ref, "main");
  assert.equal(body.boundPr?.number, 65);
  const child = await getTaskRecord(env, USER.userId, REPO, body.taskId);
  assert.equal(child.inheritBranch ?? null, null);
  assert.equal(child.mergedFromSha, "9".repeat(40));
  assert.equal(child.lastWorkTaskId, "task-merged-1");
});

test("messages during awaiting approval stay in the same conversation and do not create a new work task", async () => {
  const env = makeEnv({ GROQ_API_KEY: "test" });
  const now = new Date().toISOString();
  await createTaskRecord(env, {
    taskId: "thread-approval-hold", threadType: "chat", userId: USER.userId, repo: REPO,
    status: "CHAT", version: 1, latestTaskId: "task-approval-hold", rootThreadId: "thread-approval-hold",
    messages: [{ role: "user", content: "开始修改" }], steps: [], attachments: [], diff: [],
    createdAt: now, updatedAt: now,
  });
  await createTaskRecord(env, {
    taskId: "task-approval-hold", conversationThreadId: "thread-approval-hold", rootThreadId: "thread-approval-hold",
    threadType: "work", userId: USER.userId, repo: REPO, status: "AWAITING_APPROVAL", version: 1,
    headSha: "a".repeat(40), ci: { status: "completed", conclusion: "success", headSha: "a".repeat(40) },
    pr: { number: 91, url: "https://example.com/pr/91" }, instruction: "修改文件并开 PR",
    messages: [{ role: "user", content: "开始修改" }], steps: [], attachments: [], diff: [],
    createdAt: now, updatedAt: now,
  });
  const response = await handleChat(new Request("https://v2.example.com/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "再新增一个文件 docs/new.md", repo: REPO, threadId: "thread-approval-hold" }),
  }), env, USER, {
    listSpecs: async () => [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: {} } }],
    provider: { provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" }, async completeDetailed() { return { text: "当前任务已准备好 PR #91，正在等待你的审批。", tool_calls: [] }; } },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.kind, "chat");
  assert.equal(body.threadId, "thread-approval-hold");
  assert.equal(body.task.taskId, "thread-approval-hold");
  assert.equal(body.task.latestTaskId, "task-approval-hold");
  assert.equal((await getTaskRecord(env, USER.userId, REPO, "task-approval-hold")).status, "AWAITING_APPROVAL");
});

test("commands sent while approval is pending remain chat turns in the original thread", async () => {
  const env = makeEnv({ GROQ_API_KEY: "test" });
  const now = new Date().toISOString();
  await createTaskRecord(env, {
    taskId: "thread-approval-command", threadType: "chat", userId: USER.userId, repo: REPO,
    status: "CHAT", version: 1, latestTaskId: "task-approval-command", rootThreadId: "thread-approval-command",
    messages: [{ role: "user", content: "开始修改" }], steps: [], attachments: [], diff: [], createdAt: now, updatedAt: now,
  });
  await createTaskRecord(env, {
    taskId: "task-approval-command", conversationThreadId: "thread-approval-command", rootThreadId: "thread-approval-command",
    threadType: "work", userId: USER.userId, repo: REPO, status: "AWAITING_APPROVAL", version: 1,
    headSha: "b".repeat(40), ci: { status: "completed", conclusion: "success", headSha: "b".repeat(40) },
    pr: { number: 92, url: "https://example.com/pr/92" }, instruction: "修改文件并开 PR",
    messages: [{ role: "user", content: "开始修改" }], steps: [], attachments: [], diff: [], createdAt: now, updatedAt: now,
  });
  const response = await handleChat(new Request("https://v2.example.com/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "执行 npm test", repo: REPO, threadId: "thread-approval-command", parentTaskId: "task-approval-command" }),
  }), env, USER, {
    listSpecs: async () => [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: {} } }],
    provider: { provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" }, async completeDetailed() { return { text: "", tool_calls: [{ id: "tc-npm", name: "workspace_exec", arguments: { commands: ["npm test"] } }] }; } },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.awaitingToolApproval, true);
  assert.equal(body.approvalCard?.toolName, "workspace_exec");
  assert.equal(body.threadId, "thread-approval-command");
  assert.equal(body.task.taskId, "thread-approval-command");
  assert.equal((await getTaskRecord(env, USER.userId, REPO, "task-approval-command")).status, "AWAITING_APPROVAL");
  assert.equal((await listTaskRecords(env, USER.userId, REPO)).length, 2, "approval-waiting messages must not create another work task");
});

test("5 consecutive follow-up rounds preserve one rootThreadId and continuous parentTaskId chain", async () => {
  const env = makeEnv({ GROQ_API_KEY: "fixture-" + "5r" });
  const origFetch = globalThis.fetch;
  const responses = [
    { kind: "chat", reply: "r1" },
    { kind: "clarify", question: "r2?" },
    { kind: "work" }, { steps: [{ id: "edit-1", title: "编辑文件 1" }] },
    { kind: "chat", reply: "r4" },
    { kind: "work" }, { steps: [{ id: "edit-2", title: "编辑文件 2" }] },
  ];
  let idx = 0;
  globalThis.fetch = async () => {
    const next = responses[idx] || { steps: [{ id: "edit", title: "编辑文件" }] };
    idx++;
    return Response.json({ choices: [{ message: { content: JSON.stringify(next) } }], model: "openai/gpt-oss-120b" });
  };
  try {
    let threadId = null;
    let rootThreadId = null;
    let parentTaskId = null;
    const seenRoots = new Set();
    for (let round = 0; round < 5; round++) {
      const r = await handleChat(new Request("https://v2.example.com/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: "round " + (round + 1),
          repo: REPO,
          ...(threadId ? { threadId } : {}),
          ...(rootThreadId ? { rootThreadId } : {}),
          ...(parentTaskId ? { parentTaskId } : {}),
        }),
      }), env, USER);
      const d = await r.json();
      if (!rootThreadId) rootThreadId = d.rootThreadId;
      seenRoots.add(d.rootThreadId);
      assert.equal(d.rootThreadId, rootThreadId);
      if (d.kind === "work") {
        // planner consumes extra fetch call
        parentTaskId = d.taskId;
        threadId = d.threadId;
      } else {
        threadId = d.threadId;
        parentTaskId = d.threadId;
      }
    }
    assert.equal(seenRoots.size, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("locateFileAcrossCandidates searches current -> parent -> open_pr (preferred first) -> main", async () => {
  const searched = [];
  const env = makeEnv({
    MCP_DISPATCH_TOKEN: "test-token",
    MY_GITHUB_MCP: {
      async fetch(req) {
        const rpc = await req.json();
        const { name, arguments: args } = rpc.params;
        if (name === "list_prs") {
          return rpcOk(rpc.id, [
            { number: 12, head: { ref: "code/other" }, html_url: "https://example.com/pr/12" },
            { number: 65, head: { ref: "code/task-29a2b7674897" }, html_url: "https://example.com/pr/65" },
          ]);
        }
        if (name === "list_pr_files") return rpcOk(rpc.id, []);
        if (name === "get_branch") {
          searched.push(args.branch);
          return rpcOk(rpc.id, { name: args.branch, commit: { sha: "a".repeat(40) } });
        }
        if (name === "get_file") {
          if (args.branch === "a".repeat(40) && searched[searched.length - 1] === "code/task-29a2b7674897") {
            return rpcOk(rpc.id, "# Thesis content");
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "github_read_failed_http_404" }] } }));
        }
        return rpcOk(rpc.id, { ok: true });
      },
    },
  });
  const hit = await locateFileAcrossCandidates(env, REPO, "docs/thesis.md", { user: USER }, {
    currentBranch: "code/new-empty",
    parentBranch: "code/missing-parent",
    preferredPrNumber: 65,
  });
  assert.equal(hit.found, true);
  assert.equal(hit.source, "open_pr");
  assert.equal(hit.branch, "code/task-29a2b7674897");
  assert.equal(hit.pr?.number, 65);
  assert.equal(hit.switched, true);
  assert.deepEqual(searched, ["code/new-empty", "code/missing-parent", "code/task-29a2b7674897"]);
});

test("frontend renders #thread-binding-bar and forwards rootThreadId", () => {
  const html = readFileSync(join(REPO_ROOT, "frontend/index.html"), "utf8");
  const api = readFileSync(join(REPO_ROOT, "frontend/js/api.mjs"), "utf8");
  const app = readFileSync(join(REPO_ROOT, "frontend/js/app.mjs"), "utf8");
  const entry = readFileSync(join(REPO_ROOT, "src/orchestrator/entry.mjs"), "utf8");
  const memory = readFileSync(join(REPO_ROOT, "docs/PROJECT_MEMORY.md"), "utf8");
  const fixture = readFileSync(join(REPO_ROOT, "frontend/js/fixture.mjs"), "utf8");
  assert.ok(html.includes('id="thread-binding-bar"'));
  assert.ok(api.includes("rootThreadId"));
  assert.ok(api.includes("storedConversationId"));
  assert.ok(app.includes("storedConversationId(repo())"));
  assert.ok(app.includes("params.get(\"thread\")"));
  const switchModule = readFileSync(join(REPO_ROOT, "frontend/js/conversation-switch.mjs"), "utf8");
  assert.ok(app.includes("syncThreadBindingBar") && app.includes("rootThreadId"));
  assert.ok(switchModule.includes("conversationThreadId = task.conversationThreadId || task.taskId"));
  assert.ok(app.includes("onNewChat: () => newConversation()"));
  assert.ok(app.includes("clearConversation(); setRepo(target); activeChatThreadId = startNewConversation(target); rootThreadId = activeChatThreadId;"), "explicit home composer creation must bind the generated ID before sending");
  assert.ok(app.includes("function enterRepoThread(text, target) { if (currentTask || activeChatThreadId || activeChatThread)"));
  assert.ok(switchModule.includes("mergeConversationMessages(rootThread.messages, latest.messages)"));
  assert.ok(app.includes("result.toolCache?.status === \"hit\""));
  assert.equal(isTerminalStatus("CHAT"), true);
  assert.ok(app.includes("toolCache"));
  assert.ok(entry.includes("instruction: userPrompt.slice(0, 140)"));
  assert.ok(app.includes("const activeRepo = currentTask?.repo || activeChatThread?.repo ||"));
  assert.ok(app.includes("const conversationId = activeChatThreadId ||"));
  assert.ok(!app.includes("activeChatThreadId = storedConversationId(targetRepo) || startNewConversation(targetRepo)"), "sending from a missing active thread must not silently create a replacement conversation");
  assert.ok(memory.includes("会话连续性不变量（PR #79）"));
  assert.ok(fixture.includes("【模拟验收画面】") && fixture.includes("不是实时 Runner 执行记录"));
  assert.ok(fixture.includes("后续执行要求已更新为：") && fixture.includes("执行器会在下一次读取任务要求时应用这条补充"));
});
