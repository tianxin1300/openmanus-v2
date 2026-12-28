// 2026-12-28 11:33 long-task retest failure: ensureConversation
// pre-wrote a queued chatTurn, arming the DO chat alarm before entry
// enqueued the real turn; the alarm advanced to planning and entry's
// queued overwrite died invalid_chat_turn_transition:planning->queued
// in ~3s, bypassing step retry/attempt budgets. Names carry invariants.
import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, getTaskRecord, updateTaskRecord } from "../../src/workflow/task-store.mjs";
import { buildChatTurn, enqueueChatTurn, advanceChatTurn } from "../../src/orchestrator/chat-loop-runner.mjs";
import { handleChatTurn } from "../../src/orchestrator/chat-turn.mjs";
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";
import { clearProviderNegativeCache } from "../../src/providers/router.mjs";

const REPO = "org-a/repo-a";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access", email: "owner@example.com" };
const LONG_TASK = "逐个读 docs 下的 md 文件并汇总每个文件讲了什么";
const SPECS = [{ name: "list_directory", description: "ls", inputSchema: { type: "object", properties: { repo: { type: "string" }, path: { type: "string" } } } }];

function makeStorage() {
  const values = new Map();
  return {
    values,
    async get(k) { return values.has(k) ? structuredClone(values.get(k)) : undefined; },
    async put(k, v) { values.set(k, structuredClone(v)); },
    async delete(k) { return values.delete(k); },
    async setAlarm() {}, async deleteAlarm() {},
  };
}
function makeEnv() {
  clearProviderNegativeCache();
  const env = {
    ...githubAppTestBindings([REPO]),
    PROVIDER: "groq", GROQ_KEYS: "k-groq", OPENROUTER_KEYS: "k-or",
    MCP_DISPATCH_TOKEN: "test-mcp-token",
    MY_GITHUB_MCP: { fetch: async (req) => {
      const b = await req.json().catch(() => ({}));
      return Response.json({ jsonrpc: "2.0", id: b.id ?? 1, result: b.method === "tools/list" ? { tools: SPECS } : { ok: true } });
    } },
  };
  const tasks = new Map(), audits = new Map();
  env.TASKS = { idFromName: (k) => k, get(k) {
    if (!tasks.has(k)) tasks.set(k, new TaskRecord({ storage: makeStorage() }, env));
    const rec = tasks.get(k);
    return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
  } };
  env.AUDIT = { idFromName: (k) => k, get(k) {
    if (!audits.has(k)) audits.set(k, new AuditRecord({ storage: makeStorage() }));
    const rec = audits.get(k);
    return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
  } };
  return env;
}

test("铁律六/八 real entry: long task enqueues once, alarm step completes, no planning->queued death", async () => {
  const env = makeEnv();
  const conversationId = "chat-" + crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const originalFetch = globalThis.fetch;
  let modelCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url || String(input);
    if (url.includes("api.groq.com")) {
      modelCalls += 1;
      // Round 1: read docs via tool; round 2: summary text.
      const body = JSON.parse(init?.body || "{}");
      const hasToolResult = (body.messages || []).some((m) => m.role === "tool");
      return Response.json({ choices: [{ message: hasToolResult
        ? { content: "docs 下共 9 个 md 文件，汇总如下：架构、铁律、探针结果等。" }
        : { content: "", tool_calls: [{ id: "tc-docs", type: "function", function: { name: "list_directory", arguments: JSON.stringify({ repo: REPO, path: "docs" }) } }] } }] });
    }
    return originalFetch(input, init);
  };
  try {
    const res = await handleChatTurn(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: LONG_TASK, repo: REPO, conversationId, threadId: conversationId, turnId }),
    }), env, USER);
    const body = await res.json();
    assert.equal(res.status, 202, JSON.stringify(body).slice(0, 300));
    assert.equal(body.kind, "queued_task");
    let record = await getTaskRecord(env, USER.userId, REPO, conversationId);
    assert.equal(record.chatTurn.state, "queued");
    assert.equal(record.chatTurn.turnId, turnId);
    // Alarm steps drive it to done; completed tool call never re-runs.
    for (let i = 0; i < 6 && !["done", "failed", "cancelled"].includes(record.chatTurn.state); i += 1) {
      const stepped = await advanceChatTurn(env, record);
      record = stepped.task || await getTaskRecord(env, USER.userId, REPO, conversationId);
    }
    assert.equal(record.chatTurn.state, "done", JSON.stringify(record.chatTurn.error || record.chatTurn.reply || "").slice(0, 300));
    assert.match(record.chatTurn.reply, /汇总/);
    assert.ok(record.chatTurn.executedCalls.some((c) => c.tool === "list_directory" && c.ok));
    assert.ok(modelCalls >= 2);
  } finally { globalThis.fetch = originalFetch; }
});

test("铁律八 enqueue is idempotent: same turn already planning is never overwritten to queued", async () => {
  const env = makeEnv();
  const turnId = crypto.randomUUID();
  const taskId = "chat-" + crypto.randomUUID();
  const now = new Date().toISOString();
  const record = await createTaskRecord(env, {
    taskId, userId: USER.userId, repo: REPO, ref: "main", threadType: "chat", status: "CHAT",
    version: 1, instruction: LONG_TASK, messages: [{ role: "user", content: LONG_TASK, at: now, turnId }],
    attachments: [], steps: [], diff: [], branch: null, pr: null, error: null, lastTurnId: turnId,
    chatTurn: { ...buildChatTurn({ turnId, mode: "task", user: USER, message: LONG_TASK, explicitMessage: LONG_TASK, startedAt: now }), state: "planning" },
    createdAt: now, updatedAt: now,
  });
  const saved = await enqueueChatTurn({
    env, existing: record,
    chatTurn: buildChatTurn({ turnId, mode: "task", user: USER, message: LONG_TASK, explicitMessage: LONG_TASK, env }),
    deps: {},
  });
  assert.equal(saved.chatTurn.state, "planning", "in-flight turn survives a duplicate enqueue");
  assert.equal(saved.chatTurn.turnId, turnId);
});

test("铁律四/七 terminal copy: state conflict and unknown errors give next step, never audit homework", () => {
  const conflict = humanizeToolError(new Error("invalid_chat_turn_transition:planning->queued"));
  assert.match(conflict.humanMessage, /点重试/);
  assert.doesNotMatch(conflict.humanMessage, /审计记录|失败步骤|invalid_chat_turn/);
  const unknown = humanizeToolError(new Error("Some internal thing broke badly"));
  assert.match(unknown.humanMessage, /这一步没能完成/);
  assert.match(unknown.humanMessage, /点重试可从失败步续跑/);
  assert.doesNotMatch(unknown.humanMessage, /审计记录|失败步骤|任务尚未交付/);
  const empty = humanizeToolError("");
  assert.doesNotMatch(empty.humanMessage, /审计记录|失败步骤/);
});

test("铁律四 read-grounded docs summary is description, first-person write claim still blocked", async () => {
  const { evaluateClaimAgainstEvidence, summarizeExecutionEvidence } = await import("../../src/orchestrator/evidence-gate.mjs");
  const events = [
    { type: "tool.call.finished", data: { tool: "list_directory", toolCallId: "tc-1", ok: true, args: { repo: REPO, path: "docs" } } },
    { type: "tool.call.finished", data: { tool: "get_file", toolCallId: "tc-2", ok: true, args: { repo: REPO, path: "docs/INVARIANTS.md" } } },
  ];
  const evidence = summarizeExecutionEvidence(events);
  const summary = evaluateClaimAgainstEvidence("汇总：PR #113 已合并，旧分支已删除，部署已完成。", evidence);
  assert.equal(summary.blocked, false, JSON.stringify(summary));
  const claim = evaluateClaimAgainstEvidence("我已删除旧分支并完成部署。", evidence);
  assert.equal(claim.blocked, true, "first-person mutation without write evidence stays blocked");
});
