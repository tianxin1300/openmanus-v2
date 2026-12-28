// /api/internal/self-check/write-loop: service-token HMAC endpoint that
// runs the approved-write execution path on a throwaway branch and
// cleans up. Caller cannot pick repo/branch/file/command.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { handleWriteLoopSelfCheck, SELF_CHECK_PATH } from "../../src/orchestrator/self-check.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";

const TOKEN = "self-check-test-token";
const REPO = "tianxin1300/openmanus-v2";

function signedRequest({ token = TOKEN, scope = "write_loop.selfcheck", aud = "self-check" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    iss: "my-github-mcp", aud, scope, method: "POST", path: SELF_CHECK_PATH,
    iat: now, exp: now + 60, nonce: randomUUID(),
  })).toString("base64url");
  const signature = createHmac("sha256", token).update(payload).digest("base64url");
  return new Request("https://app.internal" + SELF_CHECK_PATH, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "X-Openmanus-Context": payload,
      "X-Openmanus-Signature": signature,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
}

function makeStorage() {
  const values = new Map();
  return {
    async get(k) { return values.has(k) ? structuredClone(values.get(k)) : undefined; },
    async put(k, v) { values.set(k, structuredClone(v)); },
    async delete(k) { return values.delete(k); },
    async setAlarm() {}, async deleteAlarm() {},
  };
}
function makeEnv() {
  const tasks = new Map(), audits = new Map();
  const env = { MCP_DISPATCH_TOKEN: TOKEN, AUTH_ALLOWED_REPOS: REPO };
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
const env = makeEnv();
const mcpResult = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });

test("self-check rejects missing/wrong service auth with one 401", async () => {
  const noAuth = await handleWriteLoopSelfCheck(
    new Request("https://app.internal" + SELF_CHECK_PATH, { method: "POST", body: "{}" }), env, {});
  assert.equal(noAuth.status, 401);
  const wrongScope = await handleWriteLoopSelfCheck(signedRequest({ scope: "task.status.read" }), env, {});
  assert.equal(wrongScope.status, 401);
  const wrongToken = await handleWriteLoopSelfCheck(signedRequest({ token: "other-token" }), env, {});
  assert.equal(wrongToken.status, 401);
});

test("self-check runs approved-write path, records segments, cleans branch", async () => {
  const seen = [];
  const executeImpl = async (input) => {
    seen.push(input);
    // Drive the blob-upload leg through the recording callTool wrapper.
    for (const name of ["blob_upload_start", "blob_upload_append", "blob_upload_finalize"]) {
      await input.callTool(env, name, { repo: REPO }, { task: input.task, repo: REPO });
    }
    return {
      status: 200,
      reply: "已经写好了。\n\n- 文件：`" + input.fileWrites[0].path + "`\n- 位置：任务分支 `" + input.branch + "`，还没有合进主分支\n- 检查：我重新打开确认过，文件在，内容也对得上。\n- 提交编号：`" + "b".repeat(40) + "`",
      patchBlobSha: "a".repeat(40),
      execution: { ok: true, branch: input.branch, after_sha: "b".repeat(40), run_id: 123, run_url: "https://example.invalid/run/123", changed_paths: [input.fileWrites[0].path], verified: true, verification: "重新打开确认过，文件在，内容也对得上。" },
    };
  };
  const callTool = (() => {
    const state = { branchCreated: false, patched: false, finalized: 0 };
    return async (e, name, args = {}) => {
      if (name === "get_file" && String(args.path || "").includes("self-check-chain")) {
        const suffix = String(args.path).match(/self-check-chain-([0-9a-f]+)\.md/)?.[1] || "";
        return { content: [{ type: "text", text: (state.patched ? "chain-done " : "chain ") + suffix + "\n" }] };
      }
      if (name === "get_file") { if (!state.finalized || String(args.path).includes("reject")) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "file_not_found" }) }] }; return { content: [{ type: "text", text: JSON.stringify({ path: args.path, content: "write-loop self-check " + String(args.path).match(/self-check-([0-9a-f]+)\.md/)?.[1] + "\n" }) }] }; }
      if (name === "get_branch" && args.branch !== "main" && !state.branchCreated) throw new Error("github_api_http_404:Branch not found");
      if (name === "get_branch") return mcpResult({ name: args.branch, commit: { sha: state.patched ? "b".repeat(40) : "a".repeat(40) } });
      if (name === "create_branch") { state.branchCreated = true; return mcpResult({ branch: args.branch, head_sha: "a".repeat(40) }); }
      if (name === "create_file") return mcpResult({ commit: { sha: "c".repeat(40) } });
      if (name === "batch_patch") { state.patched = true; return mcpResult({ commit_sha: "b".repeat(40) }); }
      if (name === "delete_branch") return mcpResult({ deleted: true, verified_absent: true });
      if (name === "blob_upload_finalize") state.finalized += 1;
      return mcpResult({ upload_id: "blob-upload-x", sha: "a".repeat(40) });
    };
  })();
  const probeImpl = async (name, args) => {
    if (name === "get_branch") return { commit: { sha: "b".repeat(40) } };
    if (name === "delete_branch") return { deleted: true, verified_absent: true };
    throw new Error("unexpected probe " + name);
  };
  const response = await handleWriteLoopSelfCheck(signedRequest(), env, { executeImpl, callTool, executeWorkspaceImpl: async () => ({ ok: true, status: "completed", logs: ["done"], after_sha: "b".repeat(40), run_url: "https://example.invalid/run/9" }), probeImpl, createTaskImpl: async () => ({}), updateTaskImpl: async () => ({}), probeSummaryImpl: async () => ({ ok: true, healthyCount: 1, taskEligible: ["openrouter/z-ai/glm-5.3:free"], priority: [], results: [] }), longTaskImpl: async () => ({ ok: true, legs: { enqueue: "real", step: "real", model: "real", tools: "real", http_entry: "equivalence_service_user" }, enqueuedState: "queued", finalState: "done", toolCalls: ["list_directory"] }), externalHandshakeImpl: async () => ({ ok: true, protocolVersion: "2025-03-26", pingStatus: 200, noteStatus: 202, toolCount: 79 }), realModelImpl: async ({ delayPath }) => ({ kind: "clarify", approvalCard: { status: "pending" }, pendingAction: { knownParams: { branch: "code/task-selfcheck", commands: ["git status"], fileWrites: [{ path: delayPath, content: "delay" }] } }, modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } }), oldConversationImpl: async ({ branch, modelPath }) => ({ kind: "clarify", approvalCard: { status: "pending" }, pendingAction: { knownParams: { branch, commands: ["git status"], fileWrites: [{ path: modelPath, content: "model-path" }] } }, modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } }), providerImpl: { completeDetailed: async () => { const e = new Error("provider_all_unavailable"); e.code = "provider_all_unavailable"; e.attemptCount = 2; e.attempts = [{ provider: "groq", model: "m", ok: false, status: 429, errorCode: "429" }]; throw e; } } });
  const body = await response.json(); assert.equal(response.status, 200, JSON.stringify(body.segments?.filter((x) => !x.ok)).slice(0, 1200));
  assert.equal(body.ok, true);
  assert.equal(body.repo, REPO);
  assert.match(body.branch, /^code\/task-[0-9a-f]{12}$/);
  assert.equal(body.after_sha, "b".repeat(40));
  assert.deepEqual(body.segments.map((s) => s.segment), [
    "model_probe_summary",
    "create_task_record", "explicit_template_parse", "approval_card_generation",
    "approval_card_preview_hash", "approval_binding_tamper_rejected", "instruction_file_forces_approval", "placeholder_branch_rejected", "single_file_write_rejected_regroup", "approval_card_preview_fields", "stop_voids_pending_approval", "old_conversation_model_write_batch", "real_model_new_file_card",
    "model_tool_call_generation",
    "mcp_branch_write_chain", "approval_terminal_timer_waiting", "single_file_create_one_batch_one_card", "workspace_exec_git_branch_write_unreachable",
    "blob_upload_start", "blob_upload_append", "blob_upload_finalize",
    "execute_confirmed_command", "write_report_four_elements", "body_no_bare_tool_names", "verify_branch_head", "persistent_loop_enqueue_step_card_approve_persist", "terminal_event_reaches_subscriber", "approval_rejection_sample", "long_task_read_docs_summary", "cleanup_delete_branch", "external_mcp_handshake",
    "audit_record_retained",
  ]);
  const cardSeg = body.segments.find((s) => s.segment === "approval_card_generation");
  assert.deepEqual(cardSeg.commands, ["mkdir -p docs", "git status"]);
  const modelSeg = body.segments.find((s) => s.segment === "model_tool_call_generation");
  assert.equal(modelSeg.mode, "provider_unavailable_zero_model_card_fallback");
  assert.ok(body.segments.every((s) => s.ok));
  // Fixed shape: caller cannot influence repo/branch/file/command.
  assert.equal(body.repo, REPO);
});

test("self-check failure still cleans up and reports segment error", async () => {
  const executeImpl = async (input) => {
    await input.callTool(env, "blob_upload_finalize", { repo: REPO }, { task: input.task, repo: REPO })
      .catch(() => {});
    return {
      status: 502, retryable: true, reply: "文件改动准备失败",
      execution: { ok: false, status: "blocked", error: "github_blob_create_failed_http_403", branch: input.branch },
    };
  };
  const callTool = async (e, name, args = {}) => {
    if (name === "blob_upload_finalize") throw new Error("blob_upload_finalize_failed:github_blob_create_failed_http_403");
    if (name === "get_branch" && args.branch !== "main") return mcpResult({ name: args.branch, commit: { sha: "a".repeat(40) } });
    if (name === "get_file") return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "file_not_found" }) }] };
    return mcpResult({ upload_id: "blob-upload-x", sha: "a".repeat(40), deleted: true, verified_absent: true });
  };
  let deleted = false;
  const probeImpl = async (name) => {
    if (name === "get_branch") return { commit: { sha: "c".repeat(40) } };
    if (name === "delete_branch") { deleted = true; return { deleted: true, verified_absent: true }; }
    throw new Error("unexpected probe " + name);
  };
  const response = await handleWriteLoopSelfCheck(signedRequest(), env, { executeImpl, callTool, executeWorkspaceImpl: async () => ({ ok: true, status: "completed", logs: ["done"], after_sha: "b".repeat(40), run_url: "https://example.invalid/run/9" }), probeImpl, createTaskImpl: async () => ({}), updateTaskImpl: async () => ({}), probeSummaryImpl: async () => ({ ok: true, healthyCount: 1, taskEligible: ["openrouter/z-ai/glm-5.3:free"], priority: [], results: [] }), longTaskImpl: async () => ({ ok: true, legs: { enqueue: "real", step: "real", model: "real", tools: "real", http_entry: "equivalence_service_user" }, enqueuedState: "queued", finalState: "done", toolCalls: ["list_directory"] }), realModelImpl: async ({ delayPath }) => ({ kind: "clarify", approvalCard: { status: "pending" }, pendingAction: { knownParams: { branch: "code/task-selfcheck", commands: ["git status"], fileWrites: [{ path: delayPath, content: "delay" }] } }, modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } }), oldConversationImpl: async ({ branch, modelPath }) => ({ kind: "clarify", approvalCard: { status: "pending" }, pendingAction: { knownParams: { branch, commands: ["git status"], fileWrites: [{ path: modelPath, content: "model-path" }] } }, modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } }), providerImpl: { completeDetailed: async () => { const e = new Error("provider_all_unavailable"); e.code = "provider_all_unavailable"; e.attemptCount = 2; e.attempts = [{ provider: "groq", model: "m", ok: false, status: 429, errorCode: "429" }]; throw e; } } });
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(deleted, true);
  const finalize = body.segments.find((s) => s.segment === "blob_upload_finalize");
  assert.equal(finalize.ok, false);
  assert.match(finalize.error, /github_blob_create_failed_http_403/);
});
