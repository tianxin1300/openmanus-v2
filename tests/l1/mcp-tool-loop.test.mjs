import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { mountMcpTools, classifyMcpTool, verifyMcpWriteReadback, assertWriteCompletionEvidence, looksLikeWriteClaim } from "../../src/tools/mcp-catalog.mjs";
import { shouldMountChatTools, runChatToolLoop, executeApprovedMcpWrite } from "../../src/orchestrator/tool-loop.mjs";
import { handleConfirmedChatCommand } from "../../src/orchestrator/command-execution.mjs";
import { createTaskState, reduceTaskEvent } from "../../frontend/js/task-panel.mjs";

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
  };
  return envRef.env;
}

const SAMPLE_SPECS = [
  { name: "get_pr", description: "Read PR status", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "close_pr", description: "Close PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "codespaces_list", description: "List codespaces", inputSchema: { type: "object", properties: {} } },
  { name: "set_secret", description: "Forbidden secret tool", inputSchema: { type: "object", properties: {} } },
  { name: "delete_secret", description: "Forbidden secret delete", inputSchema: { type: "object", properties: {} } },
  { name: "set_variable", description: "Forbidden variable write", inputSchema: { type: "object", properties: {} } },
  { name: "delete_variable", description: "Forbidden variable delete", inputSchema: { type: "object", properties: {} } },
];

test("mountMcpTools filters all secret/variable tools and classifies codespaces_list as read", async () => {
  const mounted = await mountMcpTools({}, { listSpecs: async () => SAMPLE_SPECS });
  assert.equal(mounted.ok, true);
  assert.deepEqual(mounted.tools.map((t) => t.name), ["get_pr", "close_pr", "codespaces_list"]);
  assert.equal(classifyMcpTool("get_pr"), "read");
  assert.equal(classifyMcpTool("codespaces_list"), "read");
  assert.equal(classifyMcpTool("close_pr"), "write_gated");
  for (const name of ["set_secret", "delete_secret", "set_variable", "delete_variable"]) {
    assert.equal(classifyMcpTool(name), "forbidden", name + " must be forbidden");
    assert.equal(mounted.toolMap.has(name), false, name + " must be excluded from mounted tools");
  }
});

test("tools mount by default with no keyword gate even on chitchat", async () => {
  assert.equal(shouldMountChatTools({ message: "你好" }), true);
  assert.equal(shouldMountChatTools({ message: "今天天气不错" }), true);
  const loopSrc = await readFile(new URL("../../src/orchestrator/tool-loop.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(loopSrc, /TOOL_TRIGGER_RE/);
});

test("assistant.delta tokens coalesce without backpressure and flush in order before completion", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-token-stream", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  const observed = [];
  const provider = {
    provider: "stub", model: "stub-1", lastUsed: { provider: "stub", model: "stub-1" },
    async completeDetailed(_messages, options) {
      // onToken enqueues and returns immediately; persistence is batched.
      options.onToken("你");
      observed.push((await listTaskEvents(env, thread, 0)).events.filter((event) => event.type === "assistant.delta").map((event) => event.data.text));
      options.onToken("好");
      return { text: "你好", tool_calls: [] };
    },
  };
  const response = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread, provider,
    message: "你好",
    persist: async ({ reply }) => ({ ...thread, reply }),
    listSpecs: async () => SAMPLE_SPECS,
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).reply, "你好");
  assert.deepEqual(observed, [[]], "tokens are not persisted one-by-one on the model path");
  const deltas = (await listTaskEvents(env, thread, 0)).events.filter((event) => event.type === "assistant.delta");
  assert.equal(deltas.map((event) => event.data.text).join(""), "你好");
  assert.equal(deltas[0].data.offset, 0);
});

test("write tools without readback return verified:false and never fake verified:true", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-unverified-write", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  const res = await executeApprovedMcpWrite({
    env, user: USER, repo: REPO, task: thread, conversationThread: thread,
    pendingAction: { actionType: "mcp_write_approval", knownParams: { toolName: "add_pr_comment", args: { repo: REPO, pr_number: 90, body: "hi" } } },
    provider: null,
    persist: async ({ reply }) => ({ ...thread, reply }),
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ id: 123 }) }] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.verified, false);
  assert.equal(body.unverified, true);
  assert.equal(body.unverifiedReason, "no_readback_implemented");
  assert.match(body.reply, /未回读/);
});

test("update_ref and cancel_run execute real readback verification via get_ref and get_run", async () => {
  const sha = "a".repeat(40);
  const okRef = await verifyMcpWriteReadback({
    env: {}, toolName: "update_ref", args: { repo: REPO, ref: "refs/heads/feat/x", sha }, scope: { user: USER },
    callTool: async (_e, name, args) => {
      assert.equal(name, "get_ref");
      assert.equal(args.ref, "heads/feat/x");
      return { content: [{ type: "text", text: JSON.stringify({ object: { sha } }) }] };
    },
  });
  assert.equal(okRef.verified, true);
  assert.equal(okRef.verifyTool, "get_ref");

  const badRef = await verifyMcpWriteReadback({
    env: {}, toolName: "update_ref", args: { repo: REPO, ref: "heads/feat/x", sha }, scope: { user: USER },
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ object: { sha: "b".repeat(40) } }) }] }),
  });
  assert.equal(badRef.verified, false);

  const okCancel = await verifyMcpWriteReadback({
    env: {}, toolName: "cancel_run", args: { repo: REPO, run_id: 999 }, scope: { user: USER },
    callTool: async (_e, name, args) => {
      assert.equal(name, "get_run");
      assert.equal(args.run_id, 999);
      return { content: [{ type: "text", text: JSON.stringify({ id: 999, status: "completed", conclusion: "cancelled" }) }] };
    },
  });
  assert.equal(okCancel.verified, true);
  assert.equal(okCancel.verifyTool, "get_run");

  const badCancel = await verifyMcpWriteReadback({
    env: {}, toolName: "cancel_run", args: { repo: REPO, run_id: 999 }, scope: { user: USER },
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ id: 999, status: "in_progress", conclusion: null }) }] }),
  });
  assert.equal(badCancel.verified, false);
});

test("workspace dispatch preserves supplied request_id in direct MCP context", async () => {
  const worker = await readFile(new URL("../../integrations/my-github-mcp/worker.js", import.meta.url), "utf8");
  assert.match(worker, /outerRequestId && innerRequestId && outerRequestId !== innerRequestId/);
  assert.match(worker, /request_id_mismatch/);
  assert.match(worker, /requestId = suppliedRequestId \|\| "mcp-"/);
  assert.match(worker, /invalid_request_id/);
});

test("workspace executor dispatches request_id matching workspace-runner contract", async () => {
  const execSrc = await readFile(new URL("../../src/workspace/executor.mjs", import.meta.url), "utf8");
  const dispatchSrc = await readFile(new URL("../../src/workspace/runner-dispatch.mjs", import.meta.url), "utf8");
  assert.match(dispatchSrc, /request_id:\s*payload\.requestId/);
  assert.match(execSrc, /const boundRequestId = explicitRequestId \|\| explicitRequestIdCamel;/);
  assert.match(execSrc, /explicitRequestId !== explicitRequestIdCamel/);
  assert.match(execSrc, /error: "request_id_mismatch"/);
  assert.match(execSrc, /if \(boundRequestId && !\/\^mcp-\[0-9a-f\]\{48\}\$\/\.test\(boundRequestId\)\)/);
  assert.match(execSrc, /error: "invalid_request_id"/);
  assert.match(execSrc, /"mcp-" \+ \[\.\.\.crypto\.getRandomValues\(new Uint8Array\(24\)\)\]/);
});

test("runChatToolLoop treats workspace_exec failure as terminal without retrying the model", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-ws-fail-terminal", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  let modelRounds = 0;
  let execCalls = 0;
  const provider = {
    provider: "stub", model: "stub-1", lastUsed: { provider: "stub", model: "stub-1" },
    async completeDetailed() {
      modelRounds += 1;
      return { text: "", tool_calls: [{ id: "tc-ws-1", name: "workspace_exec", arguments: { commands: ["git status"] } }] };
    },
  };
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread, provider,
    message: "查看 git 状态",
    persist: async ({ reply }) => ({ ...thread, reply }),
    listSpecs: async () => SAMPLE_SPECS,
    executeWorkspace: async () => {
      execCalls += 1;
      return { ok: false, status: "failed", error: "github_mcp_tool_error:request_id_mismatch", logs: ["github_mcp_tool_error:request_id_mismatch"] };
    },
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(modelRounds, 1);
  assert.equal(execCalls, 1);
  assert.match(body.reply, /这条命令没跑成功/);
  assert.equal(body.reply.includes('request_id_mismatch'), false, 'raw code stays in summary/logs, not reply body');
  assert.equal(body.toolCalls.length, 1);
  assert.equal(body.toolCalls[0].ok, false);
});

test("runChatToolLoop lets the model summarize successful read-only workspace_exec in natural language", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-ws-ok-continue", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  let modelRounds = 0;
  const provider = {
    provider: "stub", model: "stub-1", lastUsed: { provider: "stub", model: "stub-1" },
    async completeDetailed() {
      modelRounds += 1;
      if (modelRounds === 1) return { text: "我先帮你看一下当前分支和工作区状态。", tool_calls: [{ id: "tc-ws-ok", name: "workspace_exec", arguments: { commands: ["git status"] } }] };
      return { text: "工作区是干净的，没有未提交的改动。", tool_calls: [] };
    },
  };
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread, provider,
    message: "查看 git 状态",
    persist: async ({ reply }) => ({ ...thread, reply }),
    listSpecs: async () => SAMPLE_SPECS,
    executeWorkspace: async () => ({ ok: true, status: "completed", logs: ["working tree clean"], branch: "main" }),
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(modelRounds, 2);
  assert.equal(body.reply, "工作区是干净的，没有未提交的改动。");
  assert.doesNotMatch(body.reply, /命令已完成，输出：/);
});

test("runChatToolLoop surfaces honest failure when tools/list fails and logs tool.mount.failed", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-mount-fail", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread,
    provider: { completeDetailed: async () => { throw new Error("must_not_call_model"); } },
    message: "查 PR #90 状态",
    persist: async ({ reply }) => ({ ...thread, reply }),
    listSpecs: async () => { throw new Error("mcp_unreachable"); },
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.toolsMounted, false);
  assert.equal(body.toolMountFailed, true);
  assert.match(body.reply, /未挂载|无法拉取/);
  const ev = await listTaskEvents(env, thread, 0);
  assert.ok(ev.events.some((e) => e.type === "tool.mount.failed"));
});

test("runChatToolLoop executes read tool closed loop and records events", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-pr-read", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  assert.equal(shouldMountChatTools({ message: "查 PR #90 状态" }), true);
  let round = 0;
  const provider = {
    provider: "stub", model: "stub-1", lastUsed: { provider: "stub", model: "stub-1" },
    async completeDetailed(messages, opts) {
      round++;
      if (round === 1) {
        assert.ok(opts.tools.some((t) => t.name === "get_pr"));
        return { text: "", tool_calls: [{ id: "tc-1", name: "get_pr", arguments: { repo: REPO, pr_number: 90 } }] };
      }
      // Non-explicit read round: tools stay mounted (no slimming) so the
      // model can continue a multi-step read-only investigation.
      assert.ok(opts.tools.some((t) => t.name === "get_pr"), "non-explicit read round keeps tools mounted");
      assert.equal(opts.maxTokens, undefined, "non-explicit read round is not token-capped");
      const toolMsg = messages.find((m) => m.role === "tool");
      assert.ok(toolMsg && toolMsg.content.includes("open"));
      return { text: "PR #90 当前状态为开启中。", tool_calls: [] };
    },
  };
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread, provider,
    message: "查 PR #90 状态",
    persist: async ({ reply, boundPr }) => ({ ...thread, reply, boundPr }),
    listSpecs: async () => SAMPLE_SPECS,
    callTool: async (_env, name, args) => {
      assert.equal(name, "get_pr");
      assert.equal(args.pr_number, 90);
      return { content: [{ type: "text", text: JSON.stringify({ number: 90, state: "open", merged: false, title: "Test PR 90" }) }] };
    },
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.toolsMounted, true);
  assert.match(body.reply, /PR #90/);
  assert.equal(body.toolCalls.length, 1);
  const ev = await listTaskEvents(env, thread, 0);
  const types = ev.events.map((e) => e.type);
  assert.ok(types.includes("tool.mounted"));
  assert.ok(types.includes("tool.call.started"));
  assert.ok(types.includes("tool.call.finished"));
  const panelState = createTaskState(thread);
  for (const e of ev.events) reduceTaskEvent(panelState, e);
  assert.ok(panelState.steps.some((st) => st.title.includes("get_pr")));
});

test("runChatToolLoop blocks fake write claim without execution evidence", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-fake-claim", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  assert.equal(looksLikeWriteClaim("我已经关闭 PR #90 了。"), true);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread,
    provider: { provider: "stub", model: "s", async completeDetailed() { return { text: "我已经关闭 PR #90 了。", tool_calls: [] }; } },
    message: "查 PR #90",
    persist: async ({ reply }) => ({ ...thread, reply }),
    listSpecs: async () => SAMPLE_SPECS,
  });
  const body = await res.json();
  assert.doesNotMatch(body.reply, /服务端拦截|write_file/);
  assert.match(body.reply, /还没真正执行/);
});

test("write gate intercepts close_pr, then approved write runs readback verification and clears boundPr", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-close-pr", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", boundPr: { number: 90, state: "open", merged: false }, messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  const first = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread,
    provider: { provider: "stub", model: "s", async completeDetailed() { return { text: "", tool_calls: [{ id: "w-1", name: "close_pr", arguments: { repo: REPO, pr_number: 90 } }] }; } },
    message: "关掉 PR #90",
    persist: async ({ reply, pendingAction }) => ({ ...thread, reply, pendingAction }),
    listSpecs: async () => SAMPLE_SPECS,
    callTool: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const firstBody = await first.json();
  assert.equal(firstBody.pendingAction.actionType, "mcp_write_approval");
  assert.equal(firstBody.awaitingToolApproval, true);
  assert.equal(firstBody.approvalCard?.status, "pending");
  assert.equal(firstBody.approvalCard?.toolName, "close_pr");
  assert.equal(firstBody.approvalCard?.highImpact, true);
  assert.ok(Array.isArray(firstBody.approvalCard?.actions) && firstBody.approvalCard.actions.length === 2);

  let prState = "open";
  const calls = [];
  const callTool = async (_env, name, args) => {
    calls.push(name);
    if (name === "close_pr") { prState = "closed"; return { content: [{ type: "text", text: JSON.stringify({ number: args.pr_number, state: "closed", merged: false }) }] }; }
    if (name === "get_pr") return { content: [{ type: "text", text: JSON.stringify({ number: args.pr_number, state: prState, merged: false }) }] };
    throw new Error("unexpected:" + name);
  };
  const approved = await executeApprovedMcpWrite({
    env, user: USER, repo: REPO, task: thread, conversationThread: thread,
    pendingAction: firstBody.pendingAction,
    provider: { async complete() { return "PR #90 已关闭并通过回读确认 state=closed。"; } },
    persist: async ({ reply, pendingAction, boundPr }) => ({ ...thread, reply, pendingAction, boundPr }),
    callTool,
  });
  const body = await approved.json();
  assert.equal(approved.status, 200);
  assert.deepEqual(calls, ["close_pr", "get_pr"]);
  assert.equal(body.verified, true);
  assert.equal(body.boundPrCleared, true);
  assert.equal(body.boundPr, null);
  const ev = await listTaskEvents(env, thread, 0);
  const types = ev.events.map((e) => e.type);
  assert.ok(types.includes("tool.approval.requested"));
  assert.ok(types.includes("tool.approval.approved"));
  assert.ok(types.includes("tool.call.finished"));

  // Readback mismatch fails closed
  const badVerify = await verifyMcpWriteReadback({
    env, toolName: "close_pr", args: { repo: REPO, pr_number: 90 }, scope: { user: USER },
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ number: 90, state: "open" }) }] }),
  });
  assert.equal(badVerify.verified, false);
  assert.equal(assertWriteCompletionEvidence({ toolName: "close_pr", execResult: { ok: true }, verification: badVerify }).ok, false);
});

test("handleConfirmedChatCommand mirrors runner output events onto chat thread", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-term-1", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const workTask = { taskId: "work-term-1", userId: USER.userId, repo: REPO, status: "EXECUTING", branch: "code/term-1", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  await createTaskRecord(env, workTask);
  const res = await handleConfirmedChatCommand({
    env, user: USER, repo: REPO, task: workTask, conversationThread: thread,
    commands: ["git branch --show-current"], branch: "code/term-1",
    provider: { async complete() { return "ok"; } },
    principal: { ...USER, tenantId: USER.userId, capabilitySet: [] },
    boundPayload: {},
    persist: async () => thread,
  });
  const body = await res.json();
  assert.equal(body.hasEvents, true);
  assert.ok(body.commandExecution);
  const ev = await listTaskEvents(env, thread, 0);
  assert.ok(ev.events.some((e) => e.type === "command.started"));
  assert.ok(ev.events.some((e) => e.type === "exec.finished"));
});

test("workspace-runner.yml securely collects sandbox results into the single RESULT_DIR", () => {
  const yml = readFileSync(new URL("../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  assert.match(yml, /SANDBOX_RESULT_DIR="\$\(mktemp -d \/tmp\/workspace-exec-result\.XXXXXX\)"/);
  assert.match(yml, /sudo chown nobody:nogroup "\$SANDBOX_RESULT_DIR"/);
  assert.match(yml, /"RUNNER_TEMP=\$SANDBOX_RESULT_DIR"/);
  const collector = readFileSync(new URL("../../scripts/runner-collect-results.mjs", import.meta.url), "utf8");
  assert.match(collector, /mkdirSync\(resultDir, \{ recursive: true \}\)/);
  // P0-1 trusted checkout: the privileged collector runs the copy installed
  // outside the workspace from main, never the task branch's scripts/.
  assert.match(yml, /"(?:\$RUNNER_TEMP\/trusted-runner-scripts|\$TRUSTED_RUNNER_SCRIPTS|\$\{TRUSTED_RUNNER_SCRIPTS\}|\$TRUSTED_DIR)\/runner-collect-results\.mjs" "\$SANDBOX_RESULT_DIR" "\$RESULT_DIR" "\$COMMAND_COUNT" "\$EXEC_STATUS"/);
  assert.doesNotMatch(yml, /(?:^|\s)(?:node|bash|exec node)\s+"?(?:\.\/)?scripts\/runner-[\w.-]+\.(?:mjs|sh)"/m, "privileged steps must not execute workspace scripts/runner-*");
  assert.doesNotMatch(yml, /\$WORKSPACE_DIR\/scripts\/runner-/, "sandbox must not execute workspace scripts/runner-*");
  assert.doesNotMatch(yml, /from\s+"\.\/scripts\/runner-/, "sanitize must not import workspace scripts/runner-*");
  assert.doesNotMatch(yml, /compgen -G "\$SANDBOX_RESULT_DIR\/command-\*\.log"/);
  assert.doesNotMatch(yml, /sudo cp "\$SANDBOX_RESULT_DIR"\/command-\*\.log/);
  assert.match(yml, /name: Privileged collect sandbox execution artifacts/);
  assert.match(yml, /id: collect_artifacts/);
  assert.match(yml, /runner_result_source_path_invalid/);
  const collectIndex = yml.indexOf("id: collect_artifacts");
  assert.ok(yml.indexOf("id: run_batch") < collectIndex);
  assert.ok(collectIndex < yml.indexOf("Final sanitize and validate execution artifacts"));
  assert.match(yml, /workspace-exec-result-collected/);
  assert.match(collector, /names\.length === 0/);
  assert.match(collector, /constants\.O_NOFOLLOW/);
  assert.match(collector, /runner_result_filename_invalid/);
  assert.match(collector, /runner_result_command_logs_missing/);
  assert.match(yml, /sudo rm -rf "\$SANDBOX_HOME"/);
  assert.match(yml, /sudo rm -rf -- "\$SANDBOX_RESULT_DIR"/);
});

test("runChatToolLoop preserves tool cache state while emitting mount diagnostics", async () => {
  const env = makeEnv();
  env.TURN_METRICS = { toolListCache: { status: "miss", toolCount: SAMPLE_SPECS.length } };
  const thread = { taskId: "chat-mount-diagnostics", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread,
    provider: (() => { let n = 0; return { async completeDetailed() { n += 1; return n === 1 ? { text: "", tool_calls: [{ id: "tc-diag", name: "get_pr", arguments: { repo: REPO, pr_number: 1 } }] } : { text: "已读取工具清单。", tool_calls: [] }; } }; })(),
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ number: 1, state: "open" }) }] }),
    message: "检查工具挂载状态",
    persist: async ({ reply }) => ({ ...thread, reply }),
    listSpecs: async () => [...SAMPLE_SPECS, SAMPLE_SPECS[0]],
  });
  const body = await res.json();
  assert.equal(body.toolCache.status, "miss");
  assert.equal(body.hasEvents, true);
  const events = await listTaskEvents(env, thread, 0);
  const mounted = events.events.find((event) => event.type === "tool.mounted");
  assert.equal(mounted.data.cache, "miss");
  assert.equal(mounted.data.advertisedCount, SAMPLE_SPECS.length + 1);
  assert.deepEqual(mounted.data.duplicateTools, ["get_pr"]);
  assert.deepEqual(mounted.data.filteredTools, ["delete_secret", "delete_variable", "set_secret", "set_variable"]);
  assert.equal(mounted.data.mountedCount, 3);
});

test("runChatToolLoop suppresses mount events on tool cache hits", async () => {
  const env = makeEnv();
  env.TURN_METRICS = { toolListCache: { status: "hit", toolCount: SAMPLE_SPECS.length } };
  const thread = { taskId: "chat-mount-cache-hit", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread,
    provider: { async completeDetailed() { return { text: "缓存命中。", tool_calls: [] }; } },
    message: "继续对话",
    persist: async ({ reply }) => ({ ...thread, reply }),
    listSpecs: async () => SAMPLE_SPECS,
  });
  const body = await res.json();
  assert.equal(body.toolCache.status, "hit");
  assert.equal(body.hasEvents, false);
  const events = await listTaskEvents(env, thread, 0);
  assert.equal(events.events.some((event) => event.type === "tool.mounted"), false);
});