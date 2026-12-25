import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { handleChat, startTask } from "../../src/orchestrator/entry.mjs";
import { executeCodeTask } from "../../src/orchestrator/runner.mjs";
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";
import { applyWorkspaceChanges } from "../../src/workspace/file-ops.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, getTaskRecord } from "../../src/workflow/task-store.mjs";
import { auditFor } from "../../src/audit/index.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { buildPendingAction, evaluateDeterministicTurn } from "../../src/orchestrator/pending-action.mjs";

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
    get: (name) => ({ fetch: (i, init) => stateOf(name).instance.fetch(i instanceof Request ? i : new Request(i, init)) }),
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

const rpcOk = (id, obj) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj) }] } }), { status: 200, headers: { "content-type": "application/json" } });
const rpcErr = (id, text) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } }), { status: 200, headers: { "content-type": "application/json" } });

function makeEnv(extra = {}) {
  const env = { ...githubAppTestBindings([REPO]), ...extra };
  env.TASKS = makeTasksBinding(env);
  env.AUDIT = makeAuditBinding();
  return env;
}

function createFakeRepoMcp({ files = {}, prFiles = {} } = {}) {
  const branches = new Map([["main", { sha: "a".repeat(40), files: new Map(Object.entries(files)) }]]);
  const calls = [];
  let seq = 1;
  return {
    calls,
    branches,
    binding: {
      async fetch(req) {
        const rpc = await req.json();
        const { name, arguments: args } = rpc.params;
        calls.push({ name, args });
        if (name === "get_branch") {
          const b = branches.get(args.branch);
          return b ? rpcOk(rpc.id, { name: args.branch, commit: { sha: b.sha } }) : rpcErr(rpc.id, "branch_not_found_404");
        }
        if (name === "create_branch") {
          const base = branches.get(args.base_ref || "main");
          branches.set(args.branch, { sha: base.sha, files: new Map(base.files) });
          return rpcOk(rpc.id, { ok: true });
        }
        if (name === "get_commit") return rpcOk(rpc.id, { sha: args.ref, tree: { sha: "tree-" + args.ref } });
        if (name === "get_tree") {
          const shaRef = String(args.tree_sha || "").replace(/^tree-/, "");
          const entry = [...branches.values()].find((b) => b.sha === shaRef) || branches.get("main");
          return rpcOk(rpc.id, { truncated: false, tree: [...entry.files.entries()].map(([p, c]) => ({ path: p, type: "blob", sha: "blob-" + p, size: c.length })) });
        }
        if (name === "get_file") {
          const b = branches.get(args.branch) || [...branches.values()].find((x) => x.sha === args.branch);
          return b?.files.has(args.path) ? rpcOk(rpc.id, b.files.get(args.path)) : rpcErr(rpc.id, "github_read_failed_http_404");
        }
        if (name === "delete_file") {
          const b = branches.get(args.branch);
          if (!b?.files.has(args.path)) return rpcErr(rpc.id, "github_read_failed_http_404");
          b.files.delete(args.path);
          b.sha = String(++seq).padStart(40, "b");
          return rpcOk(rpc.id, { commit: { sha: b.sha } });
        }
        if (name === "create_file") {
          const b = branches.get(args.branch);
          if (b.files.has(args.path)) return rpcErr(rpc.id, "file_already_exists:" + args.path);
          b.files.set(args.path, args.content);
          b.sha = String(++seq).padStart(40, "b");
          return rpcOk(rpc.id, { commit: { sha: b.sha } });
        }
        if (name === "list_runs") return rpcOk(rpc.id, [{ id: 901, head_sha: args.head_sha, status: "completed", conclusion: "success", html_url: "https://example.com/runs/901" }]);
        if (name === "list_run_jobs") return rpcOk(rpc.id, [{ id: 902, name: "l1-guardrails", status: "completed", conclusion: "success" }]);
        if (name === "list_prs") return rpcOk(rpc.id, []);
        if (name === "get_pr") return rpcOk(rpc.id, { number: args.pr_number, merged: true, html_url: "https://example.com/pull/" + args.pr_number, head: { ref: "code/old" }, merge_commit_sha: "c".repeat(40) });
        if (name === "list_pr_files") return rpcOk(rpc.id, (prFiles[args.pr_number] || []).map((filename) => ({ filename })));
        if (name === "create_pr") return rpcOk(rpc.id, { number: 71, html_url: "https://example.com/pull/71" });
        return rpcOk(rpc.id, { ok: true });
      },
    },
  };
}


test("chat command confirmations resolve to workspace_exec and require a second explicit high-impact confirmation", () => {
  const ordinary = buildPendingAction({
    actionType: "command_confirmation",
    knownParams: { repo: REPO, branch: "code/task-1", command: "npm test" },
    missingSlots: ["action"], question: "执行这条命令吗？",
  });
  const ordinaryResult = evaluateDeterministicTurn({ activePendingAction: ordinary, message: "执行", repo: REPO });
  assert.equal(ordinaryResult.decision, "execute");
  assert.equal(ordinaryResult.resolvedAction.actionType, "workspace_exec");

  const dangerous = buildPendingAction({
    actionType: "command_confirmation",
    knownParams: { repo: REPO, branch: "code/task-1", command: "mv build build.old" },
    missingSlots: ["action"], question: "执行这条命令吗？",
  });
  const first = evaluateDeterministicTurn({ activePendingAction: dangerous, message: "执行", repo: REPO });
  assert.equal(first.decision, "clarify");
  assert.equal(first.pendingAction.impactConfirmed, true);
  assert.match(first.question, /确认影响并执行/);
  const second = evaluateDeterministicTurn({ activePendingAction: first.pendingAction, message: "确认影响并执行", repo: REPO });
  assert.equal(second.decision, "execute");
  assert.equal(second.resolvedAction.actionType, "workspace_exec");
});

test("chat deployment confirmations resolve to the deployment channel, not workspace_exec", () => {
  const pending = {
    ...buildPendingAction({
      actionType: "command_confirmation",
      knownParams: { repo: REPO, branch: "code/task-1", command: "wrangler rollback 31a54608-aad7-4c62-b391-6bd5a1f5c63e" },
      missingSlots: ["action"], question: "确认回滚吗？",
    }),
    impactConfirmed: true,
  };
  const result = evaluateDeterministicTurn({ activePendingAction: pending, message: "确认影响并执行", repo: REPO });
  assert.equal(result.decision, "execute");
  assert.equal(result.resolvedAction.actionType, "deployment_command");
});

test("chat command confirmation handler uses workspace_exec and the production deployment adapters", async () => {
  const entry = await readFile(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8");
  const execution = await readFile(new URL("../../src/orchestrator/command-execution.mjs", import.meta.url), "utf8");
  const principal = await readFile(new URL("../../src/orchestrator/principal.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(principal, /workspace:exec/);
  assert.match(execution, /"workspace:exec"/);
  assert.match(entry, /handleConfirmedChatCommand/);
  assert.match(execution, /executeWorkspaceTool\(/);
  assert.match(execution, /deployRuntimeManual\(/);
  assert.match(execution, /rollbackRuntimeManual\(/);
  assert.match(execution, /execution\.logs/);
});

test("1. full repro E2E: delete from a merged PR requires explicit confirmation and never replays round 1", async () => {
  const mcp = createFakeRepoMcp({ files: { "thesis.md": "# Academic Paper\\nLong content...\\n", "README.md": "# Repo\\n" } });
  const env = makeEnv({ GROQ_API_KEY: "fixture-" + "repro", MCP_DISPATCH_TOKEN: "test-token", MY_GITHUB_MCP: mcp.binding });
  const now = new Date().toISOString();
  await createTaskRecord(env, {
    taskId: "task-29a2b7674897", rootThreadId: "thread-repro-65", threadType: "work", userId: USER.userId, repo: REPO, ref: "main",
    branch: "code/task-29a2b7674897", mergeSha: "d".repeat(40), diff: [{ path: "thesis.md", status: "added", before: "", after: "# Academic Paper\\n" }],
    pr: { number: 65, url: "https://example.com/pull/65", merged: true }, status: "DELIVERED", version: 1,
    instruction: "请写一篇关于分布式系统的学术论文，保存为 thesis.md",
    messages: [{ role: "user", content: "请写一篇关于分布式系统的学术论文，保存为 thesis.md" }],
    attachments: [], steps: [], correlationId: "corr-repro-65", createdAt: now, updatedAt: now,
  });

  const origFetch = globalThis.fetch;
  let classifierCalls = 0;
  globalThis.fetch = async () => { classifierCalls++; return Response.json({ choices: [{ message: { content: JSON.stringify({ intent: "chat", confidence: 0.9, missingSlots: [] }) } }] }); };
  try {
    const res = await handleChat(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "删掉", repo: REPO, threadId: "task-29a2b7674897" }),
    }), env, USER);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.kind, "clarify");
    assert.equal(body.pendingAction?.actionType, "delete_file");
    assert.deepEqual(body.pendingAction?.knownParams?.targetPaths, ["thesis.md"]);
    assert.equal(classifierCalls, 0, "ambiguous destructive request is handled deterministically");

    const confirmRes = await handleChat(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "确认删除", repo: REPO, threadId: body.threadId || "task-29a2b7674897" }),
    }), env, USER);
    assert.equal(confirmRes.status, 202, await confirmRes.clone().text());
    assert.equal(classifierCalls, 0, "explicit confirmation must not re-call classifier");
    const confirmed = await confirmRes.json();
    assert.equal(confirmed.kind, "work");
    assert.equal(confirmed.resolvedAction?.actionType, "delete_file");
    assert.deepEqual(confirmed.resolvedAction?.targetPaths, ["thesis.md"]);

    const task = await getTaskRecord(env, USER.userId, REPO, confirmed.taskId);
    assert.equal(task.skipReplayHistory, true);
    assert.equal(task.longDoc?.enabled ?? false, false);
    assert.equal(task.steps.find((step) => step.source === "model")?.id, "delete-target-files");

    await executeCodeTask(env, structuredClone(task), { provider: "fake", model: "fake-1", complete: async () => { throw new Error("unexpected LLM call"); } });
    const done = await getTaskRecord(env, USER.userId, REPO, confirmed.taskId);
    assert.equal(done.status, "AWAITING_APPROVAL");
    assert.equal(done.pr?.number, 71);
    assert.equal(done.diff?.[0]?.path, "thesis.md");
    assert.equal(done.diff?.[0]?.status, "deleted");
    assert.ok(mcp.calls.some((call) => call.name === "delete_file" && call.args.path === "thesis.md"));
    assert.equal(mcp.calls.some((call) => call.name === "create_file"), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("2. pasted rollback command, explanation, multi-file selection and deletion stay in one conversation", async () => {
  const mcp = createFakeRepoMcp({ files: { "notes.md": "# Notes\n", "thesis.md": "# Thesis\n" } });
  const env = makeEnv({ GROQ_API_KEY: "fixture-" + "clarify", MCP_DISPATCH_TOKEN: "test-token", MY_GITHUB_MCP: mcp.binding });
  const now = new Date().toISOString();
  await createTaskRecord(env, {
    taskId: "task-multi-1", rootThreadId: "thread-multi-1", threadType: "work", userId: USER.userId, repo: REPO, ref: "main",
    branch: "code/task-multi-1", mergeSha: "e".repeat(40), diff: [{ path: "notes.md", status: "added" }, { path: "thesis.md", status: "added" }],
    pr: { number: 65, url: "https://example.com/pull/65", merged: true }, status: "DELIVERED", version: 1,
    instruction: "请写一篇长篇学术论文和笔记", messages: [{ role: "user", content: "请写一篇长篇学术论文和笔记" }],
    attachments: [], steps: [], correlationId: "corr-multi-1", createdAt: now, updatedAt: now,
  });

  const origFetch = globalThis.fetch;
  let llmCalls = 0;
  globalThis.fetch = async () => { llmCalls++; return Response.json({ choices: [{ message: { content: JSON.stringify({ kind: "work" }) } }] }); };
  try {
    const rollbackCommand = 'npx --yes wrangler@4 rollback 484299ef-2f18-442d-9725-b340bb251aa9 --name openmanus-v2 --message "Automatic rollback: production smoke or candidate verification failed"';
    const r1 = await handleChat(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: rollbackCommand, repo: REPO, threadId: "task-multi-1" }),
    }), env, USER);
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.kind, "clarify");
    assert.equal(d1.pendingAction?.actionType, "command_confirmation");
    assert.equal(d1.threadId, "task-multi-1");
    assert.equal((await getTaskRecord(env, USER.userId, REPO, d1.threadId)).pendingAction.actionType, "command_confirmation");

    const rExplain = await handleChat(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "解释", repo: REPO, threadId: d1.threadId }),
    }), env, USER);
    assert.equal(rExplain.status, 200);
    const dExplain = await rExplain.json();
    assert.equal(dExplain.kind, "chat");
    assert.equal(dExplain.threadId, d1.threadId);
    assert.equal((await getTaskRecord(env, USER.userId, REPO, d1.threadId)).pendingAction?.actionType, "command_confirmation");

    const r2 = await handleChat(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "删掉", repo: REPO, threadId: dExplain.threadId }),
    }), env, USER);
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.pendingAction?.status, "pending");
    assert.equal(d2.pendingAction?.actionType, "delete_file");
    assert.equal(d2.threadId, d1.threadId);
    assert.ok(d2.reply.includes("1. notes.md") && d2.reply.includes("2. thesis.md"));
    const llmBeforeSelection = llmCalls;

    const r3a = await handleChat(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "全部1和2", repo: REPO, threadId: d2.threadId }),
    }), env, USER);
    assert.equal(r3a.status, 200);
    const d3a = await r3a.json();
    assert.equal(d3a.kind, "clarify");
    assert.equal(d3a.threadId, d2.threadId, "selection must stay on the original thread id");
    assert.deepEqual(d3a.pendingAction?.knownParams?.targetPaths, ["notes.md", "thesis.md"]);
    assert.deepEqual(d3a.pendingAction?.missingSlots, ["confirmation"]);
    const selectedRoot = await getTaskRecord(env, USER.userId, REPO, d3a.threadId);
    assert.deepEqual(selectedRoot.pendingAction.selectionIndexes, [1, 2]);
    assert.deepEqual(selectedRoot.pendingAction.knownParams.targetPaths, ["notes.md", "thesis.md"]);

    const r3b = await handleChat(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "1+2", repo: REPO, threadId: d3a.threadId }),
    }), env, USER);
    assert.equal(r3b.status, 202);
    assert.equal(llmCalls, llmBeforeSelection, "slot fill must not invoke the classifier or model");
    const d3 = await r3b.json();
    assert.equal(d3.threadId, d2.threadId);
    assert.equal(d3.rootThreadId, "thread-multi-1");
    assert.equal(d3.pendingActionCleared, true);
    assert.deepEqual(d3.resolvedAction?.targetPaths, ["notes.md", "thesis.md"]);
    const task3 = await getTaskRecord(env, USER.userId, REPO, d3.taskId);
    assert.equal(task3.conversationThreadId, d3.threadId);
    assert.equal(task3.skipReplayHistory, true);
    assert.equal(task3.instruction, "删除目标文件：notes.md、thesis.md");
    assert.ok(task3.turnMessageStartIndex >= 1);
    assert.equal((await getTaskRecord(env, USER.userId, REPO, d2.threadId)).pendingAction, null);
    assert.equal((await getTaskRecord(env, USER.userId, REPO, d2.threadId)).latestTaskId, d3.taskId);

    await executeCodeTask(env, structuredClone(task3), { provider: "fake", model: "fake-1", complete: async () => { throw new Error("unexpected LLM call"); } });
    const done = await getTaskRecord(env, USER.userId, REPO, d3.taskId);
    assert.equal(done.status, "AWAITING_APPROVAL");
    assert.deepEqual(done.diff.filter((f) => f.status === "deleted").map((f) => f.path).sort(), ["notes.md", "thesis.md"]);
    assert.deepEqual(mcp.calls.filter((call) => call.name === "delete_file").map((call) => call.args.path).sort(), ["notes.md", "thesis.md"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("cancelling a pending command from the chat thread cancels its active work task too", async () => {
  const env = makeEnv({ GROQ_API_KEY: "fixture-command-cancel", MCP_DISPATCH_TOKEN: "test-token" });
  const now = new Date().toISOString();
  const threadId = "thread-active-command-cancel";
  const taskId = "task-active-command-cancel";
  await createTaskRecord(env, {
    taskId: threadId, threadType: "chat", userId: USER.userId, repo: REPO, status: "CHAT", version: 1,
    correlationId: "corr-active-command-cancel", latestTaskId: taskId, messages: [{ role: "user", content: "开始任务", at: now }],
    createdAt: now, updatedAt: now,
  });
  await createTaskRecord(env, {
    taskId, conversationThreadId: threadId, rootThreadId: threadId, parentTaskId: threadId,
    threadType: "work", userId: USER.userId, repo: REPO, ref: "main", branch: "code/active-command-cancel",
    status: "EXECUTING", version: 1, correlationId: "corr-active-command-cancel",
    instruction: "正在修改仓库文件", messages: [{ role: "user", content: "开始任务", at: now }],
    pendingAction: buildPendingAction({ actionType: "command_confirmation", knownParams: { repo: REPO, branch: "code/active-command-cancel", command: "git status" }, missingSlots: ["action"], question: "解释或执行？" }),
    steps: [{ id: "edit", title: "修改文件", status: "in_progress" }], attachments: [], createdAt: now, updatedAt: now,
  });
  const response = await handleChat(new Request("https://v2.example.com/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "取消", repo: REPO, threadId }),
  }), env, USER);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.pendingActionCleared, true);
  assert.match(body.reply, /已取消当前运行任务/);
  const savedTask = await getTaskRecord(env, USER.userId, REPO, taskId);
  assert.equal(savedTask.status, "CANCELLED");
  assert.equal(savedTask.pendingAction, null);
  const savedThread = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(savedThread.pendingAction, null);
});

test("3. pasting GitHub PR URL during clarify resolves PR changed files on server (1 file auto-executes, >1 lists options)", async () => {
  const mcp = createFakeRepoMcp({ files: { "thesis.md": "# Paper" }, prFiles: { 65: ["thesis.md"], 66: ["a.md", "b.md"] } });
  const env = makeEnv({ GROQ_API_KEY: "fixture-" + "prurl", MCP_DISPATCH_TOKEN: "test-token", MY_GITHUB_MCP: mcp.binding });
  const now = new Date().toISOString();
  await createTaskRecord(env, {
    taskId: "chat-prurl-1", rootThreadId: "thread-prurl-1", threadType: "chat", userId: USER.userId, repo: REPO, ref: "main",
    status: "CHAT", version: 1, instruction: "删掉文件",
    messages: [{ role: "user", content: "删掉" }, { role: "assistant", content: "请告知要删除哪一个文件或 PR 链接。" }],
    pendingAction: { actionId: "pa-wait-pr", status: "pending", actionType: "delete_file", knownParams: { repo: REPO, targetPaths: [] }, missingSlots: ["targetPath"], candidateOptions: [], question: "请告知" },
    attachments: [], steps: [], diff: [], branch: null, pr: null, correlationId: "corr-prurl-1", createdAt: now, updatedAt: now,
  });

  const rMulti = await handleChat(new Request("https://v2.example.com/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "https://github.com/org-a/repo-a/pull/66", repo: REPO, threadId: "chat-prurl-1" }),
  }), env, USER);
  assert.equal(rMulti.status, 200);
  const dMulti = await rMulti.json();
  assert.equal(dMulti.kind, "clarify");
  assert.deepEqual(dMulti.pendingAction?.candidateOptions?.map((o) => o.path), ["a.md", "b.md"]);

  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ choices: [{ message: { content: "{}" } }] }); };
  try {
    const rSingle = await handleChat(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "在 https://github.com/org-a/repo-a/pull/65 里面", repo: REPO, threadId: "chat-prurl-1" }),
    }), env, USER);
    assert.equal(rSingle.status, 202);
    assert.equal(calls, 0);
    const dSingle = await rSingle.json();
    assert.equal(dSingle.kind, "work");
    assert.equal(dSingle.pendingActionCleared, true);
    assert.deepEqual(dSingle.resolvedAction?.targetPaths, ["thesis.md"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("4. action vs file state auto-reconciliation handles file_already_exists for both update and delete intents", async () => {
  const files = new Map([["thesis.md", "old content\n"], ["dup.md", "to delete\n"]]);
  let sha = "a".repeat(40);
  let seq = 1;
  const reconciledEvents = [];
  const adapter = {
    branch: "code/reconcile",
    validatePath() {},
    async getBranchHead() { return sha; },
    async readFile(p) { return files.get(p) || ""; },
    async createFile(p) { if (files.has(p)) throw new Error("github_mcp_tool_failed:file_already_exists:" + p); files.set(p, "new"); sha = String(++seq).padStart(40, "c"); },
    async patchFile(p, search, replace) { assert.equal(files.get(p), search); files.set(p, replace); sha = String(++seq).padStart(40, "c"); },
    async deleteFile(p) { files.delete(p); sha = String(++seq).padStart(40, "c"); },
  };
  const upd = await applyWorkspaceChanges(adapter, sha, [{ action: "create", path: "thesis.md", content: "updated content\n" }], { intent: "auto", onReconcile: (ev) => reconciledEvents.push(ev) });
  assert.equal(upd.changes[0].status, "modified");
  assert.equal(upd.changes[0].reconciledFrom, "create_to_update");
  assert.equal(files.get("thesis.md"), "updated content\n");

  const del = await applyWorkspaceChanges(adapter, sha, [{ action: "create", path: "dup.md", content: "irrelevant" }], { intent: "delete", onReconcile: (ev) => reconciledEvents.push(ev) });
  assert.equal(del.changes[0].status, "deleted");
  assert.equal(del.changes[0].reconciledFrom, "create_to_delete");
  assert.equal(files.has("dup.md"), false);
  assert.equal(reconciledEvents.length, 2);
});

test("5. tool error humanization keeps raw machine code in audit while showing plain Chinese on task.error and step.error", async () => {
  const h = humanizeToolError("patch_match_count_0:src/app.mjs");
  assert.equal(h.machineCode, "patch_match_count_0");
  assert.ok(!h.humanMessage.includes("patch_match_count_0"));
  assert.ok(h.humanMessage.includes("src/app.mjs"));
  assert.match(humanizeToolError("").humanMessage, /当前步骤没有返回错误详情/);
  assert.match(humanizeToolError("unrecognized_tool_failure").humanMessage, /当前步骤未能完成/);
  assert.doesNotMatch(humanizeToolError("").humanMessage, /unknown_error|错误代码/);
  assert.doesNotMatch(humanizeToolError("unrecognized_tool_failure").humanMessage, /unrecognized_tool_failure|错误代码/);

  const mcp = createFakeRepoMcp({ files: { "src/x.mjs": "export const a = 1;\n" } });
  const env = makeEnv({ MCP_DISPATCH_TOKEN: "test-token", MY_GITHUB_MCP: mcp.binding });
  const provider = {
    provider: "fake",
    model: "fake-1",
    async complete(msgs) {
      if (msgs[0].content.includes("readPaths")) return JSON.stringify({ readPaths: ["src/x.mjs"] });
      if (msgs[0].content.includes("patches")) {
        return JSON.stringify({ summary: "patch", patches: [{ action: "patch", path: "src/x.mjs", search: "NON_EXISTENT_SNIPPET", replace: "export const a = 2;" }] });
      }
      return JSON.stringify({ steps: [{ id: "edit-x", title: "修改 src/x.mjs" }] });
    },
  };
  const startRes = await startTask("修改 src/x.mjs", REPO, env, USER, provider);
  assert.equal(startRes.status, 202);
  const { taskId } = await startRes.json();
  const created = await getTaskRecord(env, USER.userId, REPO, taskId);

  await executeCodeTask(env, structuredClone(created), provider);
  const failed = await getTaskRecord(env, USER.userId, REPO, taskId);
  assert.equal(failed.status, "FAILED");
  assert.ok(!failed.error.includes("patch_match_count_0"), "user-facing task.error must not expose raw machine code");
  assert.ok(failed.error.includes("src/x.mjs"));
  const failedStep = failed.steps.find((s) => s.id === "edit-x");
  assert.equal(failedStep.status, "failed");
  assert.equal(failedStep.error, failed.error);

  const auditEvents = await auditFor(env, failed).read();
  const failEv = (auditEvents || []).find((e) => e.type === "task.failed");
  assert.ok(failEv);
  assert.equal(failEv.payload.machineCode, "patch_match_count_0");
  assert.ok(String(failEv.payload.error || "").includes("patch_match_count_0"));
});
