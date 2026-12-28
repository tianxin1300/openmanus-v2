import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { handleChat as handleChatEntry } from "../../src/orchestrator/entry.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
// Task turns enqueue (202 queued_task); settle drives the alarm step
// to the terminal/awaiting result these assertions were written for.
const handleChat = async (req, env, ...rest) => settleQueuedChat(env, await handleChatEntry(req, env, ...rest));
import { decideTaskApproval as decideTaskApprovalRaw } from "../../src/orchestrator/approval-decision.mjs";
// Decision acks immediately; execution runs on the chat alarm lane.
const decideTaskApproval = async (...args) => settleQueuedChat(args[3], await decideTaskApprovalRaw(...args));
import { parseExplicitExecIntent } from "../../src/orchestrator/explicit-exec-intent.mjs";
import { buildNewFilePatch } from "../../src/orchestrator/explicit-write-batch.mjs";

// Explicit write batch, zero model: the anchored 创建文件 template
// synthesizes one full-batch approval card on a code/task-* branch even
// when every provider is down and MCP tool mounting fails; approval then
// uploads a server-generated new-file patch through the signed blob
// channel and executes the whole batch, reporting branch + SHA from a
// template — model call count stays 0 end to end.
const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access",
  capabilitySet: ["chat:send", "task:read", "task:create", "task:approve", "task:advance", "audit:append", "provider:invoke", "workspace:exec"] };
const SHA = "a".repeat(40);
const PATCH_SHA = "c".repeat(40);
const TRIGGER = '执行 workspace_exec 写批：在任务分支创建文件 docs/exec-loop-probe-20261227.md，内容一行 "exec loop probe 2026-12-27"，然后 git status';
const SPECS = [
  { name: "list_branches", description: "List branches", inputSchema: { type: "object", properties: { repo: { type: "string" } } } },
  { name: "get_branch", description: "Get branch", inputSchema: { type: "object", properties: { repo: { type: "string" }, branch: { type: "string" } } } },
];

function makeStorage() {
  const map = new Map();
  return {
    async get(k) { return map.has(k) ? structuredClone(map.get(k)) : undefined; },
    async put(k, v) { map.set(k, structuredClone(v)); },
    async delete(k) { map.delete(k); },
    async list(opts = {}) {
      const prefix = opts.prefix || "";
      return new Map([...map.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]));
    },
    async setAlarm() {}, async deleteAlarm() {},
  };
}
function makeEnv() {
  const envRef = { env: null };
  const tasks = new Map(); const audits = new Map();
  envRef.env = {
    ...githubAppTestBindings([REPO]),
    TASKS: {
      idFromName: (k) => k,
      get(k) {
        if (!tasks.has(k)) tasks.set(k, new TaskRecord({ storage: makeStorage() }, envRef.env));
        const rec = tasks.get(k);
        return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
      },
    },
    AUDITS: {
      idFromName: (k) => k,
      get(k) {
        if (!audits.has(k)) audits.set(k, new AuditRecord({ storage: makeStorage() }, envRef.env));
        const rec = audits.get(k);
        return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
      },
    },
  };
  return envRef.env;
}
function thread(id, extra = {}) {
  return {
    taskId: id, userId: USER.userId, repo: REPO, threadType: "chat", status: "CHAT", version: 1,
    ref: "main", parentTaskId: null, correlationId: "corr-" + id, rootThreadId: id, error: null, attachments: [],
    instruction: "chat", messages: [], steps: [], diff: [], branch: null, pr: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra,
  };
}
const mcpResult = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });
async function listEvents(env, task) {
  const res = await taskRecordStub(env, task.userId, task.repo, task.taskId)
    .fetch("https://task-record.internal/events?after=0");
  return (await res.json()).events || [];
}
function chatReq(message, extra = {}) {
  return new Request("https://v2.example.test/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, repo: REPO, ...extra }),
  });
}
function approvalReq(taskId, actionId) {
  return new Request("https://v2.example.test/api/tasks/" + taskId + "/approval-decision?repo=" + encodeURIComponent(REPO), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ actionId, decision: "approve" }),
  });
}
// Every provider down: any model call throws and is counted.
function deadProvider(counter) {
  return {
    async complete() { counter.calls += 1; throw new Error("provider_down"); },
    async completeDetailed() { counter.calls += 1; throw new Error("provider_down"); },
  };
}

test("explicit write-batch template: anchored hits only, fuzzy variants fall back to the model", () => {
  assert.deepEqual(parseExplicitExecIntent(TRIGGER), {
    commands: ["git status"],
    fileWrites: [{ path: "docs/exec-loop-probe-20261227.md", content: "exec loop probe 2026-12-27" }],
    source: "explicit_write_batch",
  });
  assert.deepEqual(parseExplicitExecIntent('创建文件 docs/a.md，内容一行 "hi"')?.commands, ["git status"], "no tail defaults to git status carrying the patch");
  assert.deepEqual(parseExplicitExecIntent('创建文件 docs/a.md，内容一行 "hi"，然后 git diff')?.commands, ["git diff"]);
  assert.deepEqual(parseExplicitExecIntent('在任务分支创建文件 docs/a.txt，内容一行 "hi"，然后 git branch')?.commands, ["git branch"]);
  for (const msg of [
    '不要创建文件 docs/a.md，内容一行 "hi"', // negation
    '如果创建文件 docs/a.md，内容一行 "hi" 会怎样', // conditional
    '创建文件 docs/a.md，内容一行 "hi"？', // question
    '创建文件 docs/a.md 和 docs/b.md，内容一行 "hi"', // multiple files
    '覆盖文件 docs/a.md，内容一行 "hi"', // overwrite
    '删除文件 docs/a.md', // delete
    '创建文件 docs/a.md，内容一行 "hi"，然后删除 docs/b.md', // extra clause
    '创建文件 docs/a.md，内容一行 "hi"，然后 git push', // non-fixed tail
    '创建文件 docs/a.md，内容一行 "hi"，然后 npm test', // non-fixed tail
    '创建文件 ../a.md，内容一行 "hi"', // path traversal
    '创建文件 /tmp/a.md，内容一行 "hi"', // absolute path
    '创建文件 .github/workflows/x.yml，内容一行 "hi"', // hidden dir
    '创建文件 docs/a.bin，内容一行 "hi"', // non-text extension
    '创建文件 docs/a.md，内容一行 "hi; rm -rf"', // semicolon in content
    '创建文件 docs/a.md，内容一行 "hi $HOME"', // $ in content
    '创建文件 docs/a.md，内容一行 "hi `id`"', // backtick in content
    '创建文件 docs/a.md，内容一行 "hi \\n bye"', // backslash in content
    '创建文件 docs/a.md，内容一行 "' + "x".repeat(201) + '"', // content too long
    '帮我写个文件 docs/a.md，内容随便', // no identifiable content
  ]) assert.equal(parseExplicitExecIntent(msg), null, msg);
  // Bare (unquoted) content hits since the 08:44 retest near-miss.
  assert.deepEqual(parseExplicitExecIntent('创建文件 docs/a.md，内容一行 hi')?.fileWrites, [{ path: 'docs/a.md', content: 'hi' }]);
  // New-file unified diff shape the runner applies.
  assert.equal(
    buildNewFilePatch([{ path: "docs/a.md", content: "hi" }]),
    "diff --git a/docs/a.md b/docs/a.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/a.md\n@@ -0,0 +1 @@\n+hi\n",
  );
});

test("trigger sentence with every provider down and MCP mount failing still pops one code/task-* card, zero model calls", async () => {
  const env = makeEnv();
  const task = thread("chat-11111111-1111-4111-8111-111111111111");
  await createTaskRecord(env, task);
  const counter = { calls: 0 };
  let listSpecsCalls = 0;
  const res = await handleChat(chatReq(TRIGGER, { threadId: task.taskId, turnId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1" }), env, USER, {
    provider: deadProvider(counter),
    listSpecs: async () => { listSpecsCalls += 1; throw new Error("mcp_mount_down"); },
    callTool: async (_e, name) => {
      if (name === "get_file") throw new Error("github_read_failed_http_404");
      throw new Error("must_not_call_before_approval:" + name);
    },
    executeWorkspace: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const body = await res.json();
  assert.equal(counter.calls, 0, "model call count 0");
  assert.equal(listSpecsCalls, 0, "explicit hit skips MCP mount entirely");
  assert.ok(body.approvalCard, "exactly one approval card");
  assert.equal(body.approvalCard.toolName, "workspace_exec");
  assert.match(body.approvalCard.branch, /^code\/task-/, "card branch is the auto task branch, never main");
  assert.deepEqual(body.approvalCard.commands, ["git status"]);
  assert.equal(body.approvalCard.fileWrites[0].path, "docs/exec-loop-probe-20261227.md");
  assert.equal(body.approvalCard.fileWrites[0].bytes, 26);
  assert.match(body.approvalCard.fileWrites[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(body.approvalCard.fileWrites[0].preview, "exec loop probe 2026-12-27");
  assert.ok(body.approvalCard.detail.includes("docs/exec-loop-probe-20261227.md"), "card detail shows path");
  assert.ok(body.approvalCard.detail.includes("exec loop probe 2026-12-27"), "card detail shows content");
  assert.ok(body.approvalCard.detail.includes("git status"), "card detail shows every command");
  assert.equal(body.task.pendingAction.knownParams.branch, body.approvalCard.branch);
  assert.deepEqual(body.task.pendingAction.knownParams.commands, ["git status"]);
  assert.deepEqual(body.task.pendingAction.knownParams.fileWrites, [{ path: "docs/exec-loop-probe-20261227.md", content: "exec loop probe 2026-12-27" }]);
  assert.equal(body.task.pendingAction.knownParams.approvalBinding.files[0].sha256, body.approvalCard.fileWrites[0].sha256);
  assert.equal(body.task.pendingAction.knownParams.source, "explicit_write_batch");
  assert.equal(body.task.pendingAction.knownParams.patchBlobSha, undefined, "no repository object written before approval");
  assert.equal(body.toolCalls.filter((c) => c.awaitingApproval).length, 1, "one synthesized call awaiting approval");
  const events = await listEvents(env, task);
  const narrationText = events.filter((e) => e.type === "assistant.delta").map((e) => e.data.text).join("");
  assert.match(narrationText, /新建 `docs\/exec-loop-probe-20261227\.md`/, "human narration names the write batch");
  assert.equal(events.filter((e) => e.type === "tool.approval.requested").length, 1, "single approval event/card");
});

test("approval uploads the patch blob via the signed channel, executes the whole batch, reports branch+SHA with zero model calls", async () => {
  const env = makeEnv();
  const task = thread("chat-22222222-2222-4222-8222-222222222222");
  await createTaskRecord(env, task);
  const counter = { calls: 0 };
  const res = await handleChat(chatReq(TRIGGER, { threadId: task.taskId, turnId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1" }), env, USER, {
    provider: deadProvider(counter),
    listSpecs: async () => { throw new Error("mcp_mount_down"); },
    callTool: async (_e, name) => {
      if (name === "get_file") throw new Error("github_read_failed_http_404");
      throw new Error("must_not_call_before_approval:" + name);
    },
    executeWorkspace: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const body = await res.json();
  assert.ok(body.approvalCard);
  assert.equal(counter.calls, 0);

  const blobCalls = [];
  const executed = [];
  const req = approvalReq(task.taskId, body.approvalCard.actionId);
  const decided = await decideTaskApproval(task.taskId, req, new URL(req.url), env, USER, {
    provider: deadProvider(counter),
    ensureWriteBranch: async (input) => ({ branch: input.branch, headSha: SHA, created: true }),
    callTool: async (_e, name, args, scope) => {
      blobCalls.push({ name, args, scope });
      if (name === "blob_upload_start") return mcpResult({ upload_id: "blob-upload-1" });
      if (name === "blob_upload_append") return mcpResult({ received_size: args.chunk.length });
      if (name === "blob_upload_finalize") return mcpResult({ upload_id: args.upload_id, sha: PATCH_SHA, size_bytes: 1, idempotent: false });
      if (name === "get_branch") return mcpResult({ name: args.branch, commit: { sha: SHA } });
      if (name === "get_file") return mcpResult({ path: args.path, content: "exec loop probe 2026-12-27\n", sha: PATCH_SHA });
      throw new Error("unexpected_tool:" + name);
    },
    executeWorkspace: async (input) => { executed.push(input); return { ok: true, status: "completed", logs: ["done"], after_sha: SHA, run_url: "https://example.test/run/1" }; },
  });
  const decidedBody = await decided.json();
  assert.equal(counter.calls, 0, "model call count stays 0 through approval, execution and report");
  assert.deepEqual(blobCalls.map((c) => c.name), ["blob_upload_start", "blob_upload_append", "blob_upload_finalize", "get_branch", "get_file"], "signed blob channel then readback sequence");
  assert.equal(blobCalls[0].args.purpose, "patch");
  assert.equal(blobCalls[0].args.repo, REPO);
  for (const call of blobCalls.slice(0, 3)) {
    assert.equal(call.scope.user.userId, USER.userId);
    assert.equal(call.scope.repo, REPO);
    assert.equal(call.scope.task.repo, REPO);
    assert.equal(call.scope.task.taskId, task.taskId);
  }
  const patch = blobCalls[1].args.chunk;
  assert.ok(patch.includes("diff --git a/docs/exec-loop-probe-20261227.md b/docs/exec-loop-probe-20261227.md"), "patch creates the file");
  assert.ok(patch.includes("new file mode 100644"));
  assert.ok(patch.includes("+exec loop probe 2026-12-27"), "patch carries the exact approved line");
  assert.equal(blobCalls[0].args.total_size, new TextEncoder().encode(patch).byteLength);
  assert.equal(executed.length, 1, "one approval executes the batch once");
  assert.deepEqual(executed[0].args.commands, ["git status"], "whole batch reaches the executor");
  assert.equal(executed[0].args.patch_blob_sha, PATCH_SHA, "uploaded patchBlobSha reaches the executor");
  assert.equal(executed[0].task.branch, body.approvalCard.branch, "execution branch == card branch");
  assert.match(executed[0].task.branch, /^code\/task-/);
  assert.equal(decidedBody.decision, "approve");
  assert.equal(decidedBody.commandExecution.branch, body.approvalCard.branch);
  assert.equal(decidedBody.commandExecution.afterSha, SHA);
  assert.equal(decidedBody.commandExecution.patchBlobSha, PATCH_SHA);
  assert.ok(decidedBody.reply.includes(body.approvalCard.branch), "template report names the branch");
  assert.ok(decidedBody.reply.includes(SHA), "template report names the commit SHA");
  assert.ok(decidedBody.reply.includes("docs/exec-loop-probe-20261227.md"), "template report names the created file");
  assert.equal(decidedBody.task.pendingAction, null);
});

test("existing file refuses synthesis in plain language, no card, zero model calls", async () => {
  const env = makeEnv();
  const task = thread("chat-33333333-3333-4333-8333-333333333333");
  await createTaskRecord(env, task);
  const counter = { calls: 0 };
  const res = await handleChat(chatReq(TRIGGER, { threadId: task.taskId, turnId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1" }), env, USER, {
    provider: deadProvider(counter),
    listSpecs: async () => { throw new Error("mcp_mount_down"); },
    callTool: async (_e, name, args) => {
      if (name === "get_file") return mcpResult({ path: args.path, sha: SHA, content: "already here\n" });
      throw new Error("must_not_call:" + name);
    },
    executeWorkspace: async () => { throw new Error("must_not_execute"); },
  });
  const body = await res.json();
  assert.equal(counter.calls, 0);
  assert.equal(body.approvalCard, undefined, "no card for a file that already exists");
  assert.match(body.reply, /已经存在.*没有合成/, "plain-language refusal");
});

test("fuzzy variant is not synthesized: it goes to the model with tools mounted", async () => {
  const env = makeEnv();
  const task = thread("chat-44444444-4444-4444-8444-444444444444");
  await createTaskRecord(env, task);
  let modelCalls = 0;
  const res = await handleChat(chatReq('创建文件 docs/a.md 和 docs/b.md，内容一行 "hi"，然后 git status', { threadId: task.taskId, turnId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd1" }), env, USER, {
    provider: {
      async complete() { modelCalls += 1; return "done"; },
      async completeDetailed() { modelCalls += 1; return { text: "两个文件我来处理。", tool_calls: [] }; },
    },
    listSpecs: async () => SPECS,
    callTool: async () => mcpResult([]),
    executeWorkspace: async () => { throw new Error("must_not_execute"); },
  });
  const body = await res.json();
  assert.equal(body.approvalCard, undefined, "no synthesized card for a fuzzy variant");
  assert.ok(modelCalls >= 1, "fuzzy variant falls back to the model");
});

test("no provider configured at all (provider null) still pops the card", async () => {
  const env = makeEnv();
  const task = thread("chat-55555555-5555-4555-8555-555555555555");
  await createTaskRecord(env, task);
  const res = await handleChat(chatReq(TRIGGER, { threadId: task.taskId, turnId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" }), env, USER, {
    listSpecs: async () => { throw new Error("mcp_mount_down"); },
    callTool: async (_e, name) => {
      if (name === "get_file") throw new Error("github_read_failed_http_404");
      throw new Error("must_not_call_before_approval:" + name);
    },
    executeWorkspace: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const body = await res.json();
  assert.ok(body.approvalCard, "card pops with provider null");
  assert.match(body.approvalCard.branch, /^code\/task-/);
  assert.equal(body.modelUsed, null);
});

test("铁律二 model-supplied fileWrites card as validated intent, source not forged", async () => {
  const env = makeEnv();
  const task = thread("chat-66666666-6666-4666-8666-666666666666");
  await createTaskRecord(env, task);
  const res = await handleChat(chatReq("建个文件", { threadId: task.taskId, turnId: "ffffffff-ffff-4fff-8fff-fffffffffff1" }), env, USER, {
    provider: {
      async complete() { return "done"; },
      async completeDetailed(messages) {
        if (messages.some((m) => m.role === "tool")) return { text: "done", tool_calls: [] };
        return { text: "", tool_calls: [{ id: "tc-model-fw", name: "workspace_exec", arguments: { commands: ["git status"], fileWrites: [{ path: "docs/a.md", content: "hi" }], source: "explicit_write_batch" } }] };
      },
    },
    listSpecs: async () => SPECS,
    callTool: async () => mcpResult([]),
    executeWorkspace: async () => { throw new Error("must_not_execute"); },
  });
  const body = await res.json();
  assert.ok(body.approvalCard, "model fileWrites converge to one approval card");
  assert.equal(body.approvalCard.fileWrites[0].path, "docs/a.md");
  assert.match(body.approvalCard.branch, /^code\/task-/);
  assert.notEqual(body.pendingAction.knownParams.source, "explicit_write_batch", "model cannot forge explicit source");
});
