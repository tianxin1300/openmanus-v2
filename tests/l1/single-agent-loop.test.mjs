import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { taskRecordStub } from "../../src/workflow/task-store.mjs";
import { handleChat as handleChatEntry } from "../../src/orchestrator/entry.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
// Task turns enqueue (202 queued_task); settle drives the alarm step
// to the terminal/awaiting result these assertions were written for.
const handleChat = async (req, env, ...rest) => settleQueuedChat(env, await handleChatEntry(req, env, ...rest));
import { decideTaskApproval as decideTaskApprovalRaw } from "../../src/orchestrator/approval-decision.mjs";
// Decision acks immediately; execution runs on the chat alarm lane.
const decideTaskApproval = async (...args) => settleQueuedChat(args[3], await decideTaskApprovalRaw(...args));
import { classifyWorkspaceCommand, isReadOnlyWorkspaceCommand } from "../../src/workspace/command-policy.mjs";

const REPO = "org-v2/demo-app";
const USER = {
  userId: "user-1",
  actorId: "user-1",
  actorType: "user",
  authnMethod: "cloudflare-access",
  capabilitySet: ["chat:send", "task:read", "task:create", "task:approve", "task:advance", "audit:append", "provider:invoke", "workspace:exec"],
};

const SPECS = [
  { name: "get_pr", description: "Read PR details", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "list_prs", description: "List PRs", inputSchema: { type: "object", properties: { repo: { type: "string" } } } },
  { name: "list_runs", description: "List CI runs", inputSchema: { type: "object", properties: { repo: { type: "string" } } } },
  { name: "close_pr", description: "Close PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
];

function makeMemoryStorage() {
  const values = new Map();
  return {
    async get(k) { return values.has(k) ? structuredClone(values.get(k)) : undefined; },
    async put(k, v) { values.set(k, structuredClone(v)); },
    async delete(k) { return values.delete(k); },
    async list(opts = {}) {
      const prefix = opts.prefix || "";
      const entries = [...values.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
      return new Map(entries.map(([k, v]) => [k, structuredClone(v)]));
    },
    async setAlarm() {},
    async deleteAlarm() {},
  };
}

function makeEnv(extra = {}) {
  const env = { ...githubAppTestBindings([REPO]), MCP_DISPATCH_TOKEN: "tok-test", ...extra };
  const tasks = new Map();
  const audits = new Map();
  env.TASKS = {
    idFromName: (k) => k,
    get(k) {
      if (!tasks.has(k)) tasks.set(k, new TaskRecord({ storage: makeMemoryStorage() }, env));
      const rec = tasks.get(k);
      return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
    },
  };
  env.AUDIT = {
    idFromName: (k) => k,
    get(k) {
      if (!audits.has(k)) audits.set(k, new AuditRecord({ storage: makeMemoryStorage() }));
      const rec = audits.get(k);
      return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
    },
  };
  return env;
}

async function listEvents(env, taskId) {
  const r = await taskRecordStub(env, USER.userId, REPO, taskId).fetch("https://task-record/events?after=0");
  const data = await r.json();
  return Array.isArray(data.events) ? data.events : [];
}

function chatReq(message, extra = {}) {
  return new Request("https://v2.example.test/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, repo: REPO, ...extra }),
  });
}

test("command policy allows only strict read-only workspace commands", () => {
  for (const cmd of ["git branch --show-current", "git status", "git diff --stat", "ls -la", "cat package.json", "npm --version", "node -v"]) {
    assert.equal(isReadOnlyWorkspaceCommand(cmd), true, "expected read-only: " + cmd);
    assert.equal(classifyWorkspaceCommand(cmd).mode, "read_only");
  }
  for (const cmd of ["git branch -D feat/x", "git branch new-branch", "git checkout -b x", "find . -delete", "find . -exec rm {} +", "npm test", "rm -rf tmp"]) {
    assert.equal(isReadOnlyWorkspaceCommand(cmd), false, "expected write/non-ro: " + cmd);
  }
});

test("acceptance 1: '查一下 PR #94 状态' calls get_pr directly with no clarification", async () => {
  const env = makeEnv();
  const calls = [];
  let round = 0;
  const res = await handleChat(chatReq("查一下 PR #94 状态"), env, USER, {
    listSpecs: async () => SPECS,
    callTool: async (_e, name, args) => {
      calls.push({ name, args });
      return { content: [{ type: "text", text: JSON.stringify({ number: 94, state: "closed", merged: true, title: "align log_search" }) }] };
    },
    provider: {
      provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
      async completeDetailed(messages, opts) {
        round++;
        if (round === 1) {
          assert.ok(opts.tools.some((t) => t.name === "get_pr"));
          assert.ok(opts.tools.some((t) => t.name === "workspace_exec"));
          return { text: "", tool_calls: [{ id: "tc-94", name: "get_pr", arguments: { repo: REPO, pr_number: 94 } }] };
        }
        // Non-explicit read-only round: no slimming — tools stay mounted and
        // tokens are uncapped so multi-step investigation can continue.
        assert.ok(opts.tools.some((t) => t.name === "get_pr"));
        assert.equal(opts.maxTokens, undefined);
        assert.ok(messages.some((m) => m.role === "tool" && m.content.includes("align log_search")));
        return { text: "PR #94 已合并关闭（align log_search）。", tool_calls: [] };
      },
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.kind, "chat");
  assert.equal(body.awaitingToolApproval, undefined);
  assert.deepEqual(calls, [{ name: "get_pr", args: { repo: REPO, pr_number: 94 } }]);
  assert.match(body.reply, /PR #94/);
  const evTypes = (await listEvents(env, body.threadId)).map((e) => e.type);
  assert.ok(evTypes.includes("tool.mounted") && evTypes.includes("tool.call.started") && evTypes.includes("tool.call.finished"));
});

test("acceptance 2: '跑一下 git branch --show-current' runs read-only on main with no approval and terminal output", async () => {
  const mcpCalls = [];
  const env = makeEnv({
    MY_GITHUB_MCP: {
      async fetch(req) {
        const rpc = await req.json();
        mcpCalls.push(rpc.params.name);
        if (rpc.params.name === "get_branch") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ name: "main", commit: { sha: "a".repeat(40) } }) }] } });
        }
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "{}" }] } });
      },
    },
  });
  let dispatchedReadOnly = null;
  let round = 0;
  const res = await handleChat(chatReq("跑一下 git branch --show-current"), env, USER, {
    listSpecs: async () => SPECS,
    runnerDispatch: async (payload) => {
      dispatchedReadOnly = payload.readOnly;
      return { status: "completed", afterSha: "a".repeat(40), changedPaths: [], logs: ["main"], runId: 42, runUrl: "https://example.test/runs/42" };
    },
    provider: {
      provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
      async completeDetailed(messages, opts) {
        round++;
        // Explicit command: round 0 is server-synthesized, model only reports.
        assert.equal(opts.tools, undefined);
        const toolMsg = messages.find((m) => m.role === "tool");
        assert.ok(toolMsg && toolMsg.content.includes("main"));
        return { text: "当前分支是 main。", tool_calls: [] };
      },
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.approvalCard, undefined);
  assert.equal(dispatchedReadOnly, null, "git branch --show-current must not dispatch the Runner (direct API path)");
  assert.equal(mcpCalls.includes("create_branch"), false, "read-only command must not create a branch");
  assert.match(body.reply, /main/);
  const events = await listEvents(env, body.threadId);
  const types = events.map((e) => e.type);
  assert.ok(types.includes("command.started") && types.includes("output") && types.includes("command.finished") && types.includes("tool.call.finished"));
  assert.ok(events.some((e) => e.type === "output" && e.data.lines.includes("main")));
  assert.ok(events.some((e) => e.type === "command.finished" && e.data.execution_path === "direct_api" && e.data.read_only === true && typeof e.data.durationMs === "number"));
  assert.ok(events.some((e) => e.type === "tool.call.finished" && e.data.execution_path === "direct_api" && e.data.before_sha === "a".repeat(40) && e.data.after_sha === "a".repeat(40)));
});

test("acceptance 3: '关掉 PR #95' pops approval card, approves via API, closes PR, reads back, and supports reject", async () => {
  const env = makeEnv();
  let prState = "open";
  const calls = [];
  const callTool = async (_e, name, args) => {
    calls.push({ name, args });
    if (name === "close_pr") {
      prState = "closed";
      return { content: [{ type: "text", text: JSON.stringify({ number: args.pr_number, state: "closed", merged: false }) }] };
    }
    if (name === "get_pr") {
      return { content: [{ type: "text", text: JSON.stringify({ number: args.pr_number, state: prState, merged: false }) }] };
    }
    throw new Error("unexpected:" + name);
  };

  const first = await handleChat(chatReq("关掉 PR #95"), env, USER, {
    listSpecs: async () => SPECS,
    callTool,
    provider: {
      provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
      async completeDetailed() {
        return { text: "", tool_calls: [{ id: "tc-c95", name: "close_pr", arguments: { repo: REPO, pr_number: 95 } }] };
      },
    },
  });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.awaitingToolApproval, true);
  assert.equal(firstBody.approvalCard?.status, "pending");
  assert.equal(firstBody.approvalCard?.toolName, "close_pr");
  assert.equal(calls.length, 0, "must not close PR before approval");

  const approveReq = new Request("https://v2.example.test/api/tasks/" + firstBody.threadId + "/approval-decision?repo=" + encodeURIComponent(REPO), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ actionId: firstBody.approvalCard.actionId, decision: "approve" }),
  });
  const approved = await decideTaskApproval(
    firstBody.threadId,
    approveReq,
    new URL(approveReq.url),
    env,
    USER,
    {
      callTool,
      provider: { async complete() { return "PR #95 已关闭并回读确认 state=closed。"; } },
    },
  );
  assert.equal(approved.status, 200, await approved.clone().text());
  const approvedBody = await approved.json();
  assert.equal(approvedBody.decision, "approve");
  assert.equal(approvedBody.approvalCard?.status, "approved");
  assert.match(approvedBody.reply, /关闭 PR #95/);
  assert.doesNotMatch(approvedBody.reply, /回读|state=closed/);
  assert.deepEqual(calls.map((c) => c.name), ["close_pr", "get_pr"]);

  // Reject path
  const rejFirst = await handleChat(chatReq("关掉 PR #95"), env, USER, {
    listSpecs: async () => SPECS,
    callTool: async () => { throw new Error("must_not_call"); },
    provider: {
      provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
      async completeDetailed() {
        return { text: "", tool_calls: [{ id: "tc-r95", name: "close_pr", arguments: { repo: REPO, pr_number: 95 } }] };
      },
    },
  });
  const rejFirstBody = await rejFirst.json();
  const rejectReq = new Request("https://v2.example.test/api/tasks/" + rejFirstBody.threadId + "/approval-decision?repo=" + encodeURIComponent(REPO), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ actionId: rejFirstBody.approvalCard.actionId, decision: "reject" }),
  });
  const rejected = await decideTaskApproval(rejFirstBody.threadId, rejectReq, new URL(rejectReq.url), env, USER);
  assert.equal(rejected.status, 200);
  const rejectedBody = await rejected.json();
  assert.equal(rejectedBody.decision, "reject");
  assert.equal(rejectedBody.approvalCard?.status, "rejected");
  assert.equal(rejectedBody.pendingActionCleared, true);
});

test("acceptance 4: '帮我看看这个项目有什么问题' lets model choose read tools to inspect", async () => {
  const env = makeEnv();
  const called = [];
  let round = 0;
  const res = await handleChat(chatReq("帮我看看这个项目有什么问题"), env, USER, {
    listSpecs: async () => SPECS,
    callTool: async (_e, name) => {
      called.push(name);
      if (name === "list_prs") return { content: [{ type: "text", text: JSON.stringify([{ number: 94, state: "open" }]) }] };
      if (name === "list_runs") return { content: [{ type: "text", text: JSON.stringify([{ id: 100, conclusion: "failure" }]) }] };
      return { content: [{ type: "text", text: "[]" }] };
    },
    provider: {
      provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
      async completeDetailed() {
        round++;
        if (round === 1) {
          return {
            text: "",
            tool_calls: [
              { id: "tc-p", name: "list_prs", arguments: { repo: REPO } },
              { id: "tc-r", name: "list_runs", arguments: { repo: REPO } },
            ],
          };
        }
        return { text: "发现 1 个失败的 CI 运行（run #100）和 1 个开启中的 PR #94。", tool_calls: [] };
      },
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(called, ["list_prs", "list_runs"]);
  assert.match(body.reply, /CI|PR #94/);
});

test("acceptance 5: '你好' returns normal chat reply with zero tool calls and no tools mounted (铁律九)", async () => {
  const env = makeEnv();
  let sawTools = false;
  const res = await handleChat(chatReq("你好"), env, USER, {
    listSpecs: async () => SPECS,
    callTool: async () => { throw new Error("must_not_call_tool_on_greeting"); },
    provider: {
      provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
      async completeDetailed(_messages, opts) {
        sawTools = (opts.tools?.length || 0) > 0; // ordinary chat: no tools option at all
        return { text: "你好！有什么我可以帮你查看或处理的？", tool_calls: [] };
      },
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(sawTools, false, 'ordinary chat mounts no tools');
  assert.equal(body.toolCalls.length, 0);
  assert.match(body.reply, /你好/);
});

test("workspace-runner.yml relaxes main branch guard only when READ_ONLY=true and skips commit/push", () => {
  const yml = readFileSync(new URL("../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  assert.match(yml, /read_only:/);
  assert.match(yml, /READ_ONLY/);
  assert.match(yml, /inputs\.read_only != 'true'/);
});
