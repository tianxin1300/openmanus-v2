// /api/internal/self-check/write-loop: service-token HMAC endpoint that
// runs the approved-write execution path on a throwaway branch and
// cleans up. Caller cannot pick repo/branch/file/command.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { handleWriteLoopSelfCheck, SELF_CHECK_PATH } from "../../src/orchestrator/self-check.mjs";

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

const env = { MCP_DISPATCH_TOKEN: TOKEN, AUTH_ALLOWED_REPOS: REPO };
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
      reply: "done",
      patchBlobSha: "a".repeat(40),
      execution: { ok: true, branch: input.branch, after_sha: "b".repeat(40), run_id: 123, run_url: "https://example.invalid/run/123", changed_paths: [input.fileWrites[0].path] },
    };
  };
  const callTool = async (e, name) => mcpResult({ upload_id: "blob-upload-x", sha: "a".repeat(40) });
  const probeImpl = async (name, args) => {
    if (name === "get_branch") return { commit: { sha: "b".repeat(40) } };
    if (name === "delete_branch") return { deleted: true, verified_absent: true };
    throw new Error("unexpected probe " + name);
  };
  const response = await handleWriteLoopSelfCheck(signedRequest(), env, { executeImpl, callTool, probeImpl, createTaskImpl: async () => ({}), updateTaskImpl: async () => ({}), probeSummaryImpl: async () => ({ ok: true, healthyCount: 1, taskEligible: ["openrouter/z-ai/glm-5.3:free"], priority: [], results: [] }), oldConversationImpl: async ({ branch, modelPath }) => ({ kind: "clarify", approvalCard: { status: "pending" }, pendingAction: { knownParams: { branch, commands: ["git status"], fileWrites: [{ path: modelPath, content: "model-path" }] } }, modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } }), providerImpl: { completeDetailed: async () => { const e = new Error("provider_all_unavailable"); e.code = "provider_all_unavailable"; e.attemptCount = 2; e.attempts = [{ provider: "groq", model: "m", ok: false, status: 429, errorCode: "429" }]; throw e; } } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.repo, REPO);
  assert.match(body.branch, /^code\/task-[0-9a-f]{12}$/);
  assert.match(seen[0].task.taskId, /^chat-[0-9a-f-]{36}$/);
  assert.equal(body.after_sha, "b".repeat(40));
  assert.deepEqual(body.segments.map((s) => s.segment), [
    "model_probe_summary",
    "create_task_record", "explicit_template_parse", "approval_card_generation",
    "approval_card_preview_hash", "approval_binding_tamper_rejected", "instruction_file_forces_approval", "placeholder_branch_rejected", "single_file_write_rejected_regroup", "approval_card_preview_fields", "stop_voids_pending_approval", "old_conversation_model_write_batch",
    "model_tool_call_generation",
    "blob_upload_start", "blob_upload_append", "blob_upload_finalize",
    "execute_confirmed_command", "verify_branch_head", "cleanup_delete_branch",
    "audit_record_retained",
  ]);
  const cardSeg = body.segments.find((s) => s.segment === "approval_card_generation");
  assert.deepEqual(cardSeg.commands, ["mkdir -p docs", "git status"]);
  const modelSeg = body.segments.find((s) => s.segment === "model_tool_call_generation");
  assert.equal(modelSeg.mode, "provider_unavailable_zero_model_card_fallback");
  assert.ok(body.segments.every((s) => s.ok));
  // Fixed shape: caller cannot influence repo/branch/file/command.
  assert.equal(seen[0].repo, REPO);
  assert.deepEqual(seen[0].commands, ["git status"]);
  assert.equal(seen[0].task.selfCheck, true);
  assert.equal(seen[0].provider, null);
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
  const callTool = async () => { throw new Error("blob_upload_finalize_failed:github_blob_create_failed_http_403"); };
  let deleted = false;
  const probeImpl = async (name) => {
    if (name === "get_branch") return { commit: { sha: "c".repeat(40) } };
    if (name === "delete_branch") { deleted = true; return { deleted: true, verified_absent: true }; }
    throw new Error("unexpected probe " + name);
  };
  const response = await handleWriteLoopSelfCheck(signedRequest(), env, { executeImpl, callTool, probeImpl, createTaskImpl: async () => ({}), updateTaskImpl: async () => ({}), probeSummaryImpl: async () => ({ ok: true, healthyCount: 1, taskEligible: ["openrouter/z-ai/glm-5.3:free"], priority: [], results: [] }), oldConversationImpl: async ({ branch, modelPath }) => ({ kind: "clarify", approvalCard: { status: "pending" }, pendingAction: { knownParams: { branch, commands: ["git status"], fileWrites: [{ path: modelPath, content: "model-path" }] } }, modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } }), providerImpl: { completeDetailed: async () => { const e = new Error("provider_all_unavailable"); e.code = "provider_all_unavailable"; e.attemptCount = 2; e.attempts = [{ provider: "groq", model: "m", ok: false, status: 429, errorCode: "429" }]; throw e; } } });
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(deleted, true);
  const finalize = body.segments.find((s) => s.segment === "blob_upload_finalize");
  assert.equal(finalize.ok, false);
  assert.match(finalize.error, /github_blob_create_failed_http_403/);
});
