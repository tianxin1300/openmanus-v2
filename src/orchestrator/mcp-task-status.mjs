// Internal task-status endpoint for the my-github-mcp Worker.
//
// The MCP Worker's get_task_status tool only accepts a signed gateway
// context (user + repository + caller task, minted by this Worker's
// signedMcpHeaders). It then forwards a short-lived HMAC service context
// over the GATEWAY service binding to this route. The lookup is keyed by
// exactly (user, repo, task_id): a task owned by another user or living in
// another repository is indistinguishable from a missing task and returns
// the same 404 task_not_found body, so existence never leaks across scope.
import { getTaskRecord, summarizeTask } from "../workflow/task-store.mjs";
import { json } from "../shared/http.mjs";

const TASK_ID_RE = /^task-[A-Za-z0-9][A-Za-z0-9._:-]{7,100}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const enc = new TextEncoder();

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  return diff === 0;
}

function decodeBase64Url(value) {
  const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = s + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function serviceTokens(env) {
  return [env?.MCP_DISPATCH_TOKEN, env?.MCP_DISPATCH_TOKEN_SECONDARY]
    .filter((value) => typeof value === "string" && value.length > 0);
}

// Returns the verified service context, or null for any auth failure.
// Every failure mode collapses to the same unauthorized response.
async function verifyServiceContext(request, env) {
  const tokens = serviceTokens(env);
  if (!tokens.length) return null;
  const authorization = request.headers.get("Authorization") || "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const payload = request.headers.get("X-Openmanus-Context") || "";
  const signature = request.headers.get("X-Openmanus-Signature") || "";
  if (!bearer || !payload || !signature) return null;
  const matched = tokens.filter((token) => timingSafeEqual(bearer, token));
  if (!matched.length) return null;
  let signatureBytes;
  try { signatureBytes = decodeBase64Url(signature); } catch { return null; }
  let verified = false;
  for (const secret of matched) {
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (await crypto.subtle.verify("HMAC", key, signatureBytes, enc.encode(payload))) { verified = true; break; }
  }
  if (!verified) return null;
  let context;
  try { context = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload))); } catch { return null; }
  const now = Math.floor(Date.now() / 1000);
  if (!context || typeof context !== "object" || Array.isArray(context) ||
      context.iss !== "my-github-mcp" || context.aud !== "mcp-task-status" ||
      context.scope !== "task.status.read" || context.method !== "POST" ||
      context.path !== "/api/internal/mcp/task-status" ||
      !Number.isInteger(context.iat) || !Number.isInteger(context.exp) ||
      context.iat > now + 2 || context.exp < now - 2 || context.exp <= context.iat ||
      context.exp - context.iat > 60 ||
      typeof context.user !== "string" || !context.user ||
      typeof context.repo !== "string" || !REPO_RE.test(context.repo) ||
      typeof context.task_id !== "string" || !TASK_ID_RE.test(context.task_id) ||
      typeof context.caller_task_id !== "string" || !context.caller_task_id ||
      typeof context.nonce !== "string" || !/^[0-9a-f-]{36}$/i.test(context.nonce)) {
    return null;
  }
  return context;
}

export async function handleMcpTaskStatus(request, env) {
  const context = await verifyServiceContext(request, env);
  if (!context) return json({ ok: false, code: "unauthorized" }, 401);
  let body = null;
  try { body = await request.json(); } catch { /* handled below */ }
  if (!body || typeof body !== "object" || Array.isArray(body) || body.task_id !== context.task_id) {
    return json({ ok: false, code: "task_not_found" }, 404);
  }
  if (!env?.TASKS) return json({ ok: false, code: "task_status_unavailable" }, 503);
  let task = null;
  try {
    task = await getTaskRecord(env, context.user, context.repo, context.task_id);
  } catch {
    return json({ ok: false, code: "task_status_unavailable" }, 503);
  }
  // Cross-user / cross-repo / missing all land here with one response.
  if (!task || task.userId !== context.user || task.repo !== context.repo || task.taskId !== context.task_id) {
    return json({ ok: false, code: "task_not_found" }, 404);
  }
  const summary = summarizeTask(task);
  return json({
    ok: true,
    task_id: task.taskId,
    repo: task.repo,
    status: task.status,
    branch: task.branch || null,
    ref: summary.ref,
    thread_type: summary.threadType,
    last_turn_status: summary.lastTurnStatus,
    stream_warning: summary.streamWarning,
    pr_number: summary.prNumber,
    pr_url: summary.prUrl,
    pr_state: summary.prState,
    pr_merged: summary.prMerged,
    merge_sha: summary.mergeSha,
    created_at: summary.createdAt,
    updated_at: summary.updatedAt,
  });
}
