import { json, readJson } from "../shared/http.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";
import { taskRecordStub, runnerClaimPointerKey } from "../workflow/task-store.mjs";
import { CLAIM_WINDOW_MS, sha256Hex } from "../workflow/task-events.mjs";

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CLAIM_ID_RE = /^[A-Za-z0-9_-]{32,128}$/;
const TENANT_KEY_RE = /^[0-9a-f]{64}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUNNER_WORKFLOW_PATH = ".github/workflows/workspace-runner.yml";
const TASK_URL = "https://task.internal";

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function runnerTenantKey(userId) {
  return sha256Hex("runner-tenant\u0000" + String(userId || ""));
}

async function deriveClaimToken(env, { toolCallId, claimId, runId, userId }) {
  const secret = String(env?.MCP_DISPATCH_TOKEN || env?.GIT_OPS_RELAY_HMAC_SECRET || "");
  if (!secret) throw new Error("runner_claim_token_secret_unavailable");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const message = ["workspace-runner-claim", userId, claimId, toolCallId, String(runId)].join("\\u0000");
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return base64url(new Uint8Array(signature));
}

function generateClaimId() {
  return base64url(crypto.getRandomValues(new Uint8Array(24)));
}

function pointerStub(env, tenantKey, claimId) {
  return env.TASKS.get(env.TASKS.idFromName(runnerClaimPointerKey(tenantKey, claimId)));
}

function branchOwnerStub(env, repo, branch) {
  return env.TASKS.get(env.TASKS.idFromName("__runner_branch_owner__\u0000" + String(repo).toLowerCase() + "\u0000" + branch));
}

function post(stub, path, body) {
  return stub.fetch(TASK_URL + path, { method: "POST", body: JSON.stringify(body) });
}

export async function registerRunnerClaim(env, task, toolCallId) {
  let branchLeaseAcquired = task?.branch === "main";
  try {
    if (!env?.TASKS || !task?.userId || !REPO_RE.test(String(task.repo || "")) || !ID_RE.test(String(task.taskId || "")) || !ID_RE.test(String(toolCallId || "")) || !/^(?:main|code\/[A-Za-z0-9._/-]+)$/.test(String(task.branch || "")) || String(task.branch || "").split("/").some(part => !part || part === "." || part === "..")) {
      return { ok: false, reason: "invalid_claim_inputs", message: "Runner 认领参数缺失或不合法，实时输出未建立。" };
    }
    const ownerTaskId = ID_RE.test(String(task.rootThreadId || "")) ? String(task.rootThreadId) : String(task.taskId);
    if (task.branch !== "main") {
      const owner = { userId: task.userId, repo: task.repo, taskId: ownerTaskId, branch: task.branch, leaseId: toolCallId, ttlMs: 60000 };
      const lock = await post(branchOwnerStub(env, task.repo, task.branch), "/branch-lock/acquire", owner);
      if (!lock.ok) return { ok: false, leaseAcquired: false, reason: lock.status === 409 ? "runner_branch_owned_by_another_task" : "runner_branch_owner_lock_http_" + lock.status, message: "该 code 分支已绑定其他任务线程，拒绝跨任务写入。" };
      branchLeaseAcquired = true;
    }
    const claimId = generateClaimId();
    const tenantKey = await runnerTenantKey(task.userId);
    const pointer = { userId: task.userId, tenantKey, claimId, repo: task.repo, taskId: task.taskId, ownerTaskId, branch: task.branch, toolCallId, claimDeadline: Date.now() + CLAIM_WINDOW_MS };
    const ptrRes = await post(pointerStub(env, tenantKey, claimId), "/claim/pointer", pointer);
    if (!ptrRes.ok) {
      return { ok: false, leaseAcquired: branchLeaseAcquired, reason: "claim_pointer_http_" + ptrRes.status, message: "Runner 认领指针写入失败（HTTP " + ptrRes.status + "），实时输出不可用。" };
    }
    const reg = await post(taskRecordStub(env, task.userId, task.repo, task.taskId), "/claim/register", { toolCallId, claimId, userId: task.userId });
    if (!reg.ok) {
      return { ok: false, leaseAcquired: branchLeaseAcquired, reason: "claim_register_http_" + reg.status, message: "Runner 认领注册失败（HTTP " + reg.status + "），实时输出不可用。" };
    }
    return { ok: true, leaseAcquired: branchLeaseAcquired, claimId, tenantKey };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error("registerRunnerClaim_failed", task?.taskId || "", reason);
    return { ok: false, leaseAcquired: branchLeaseAcquired, reason: "claim_register_error:" + reason.slice(0, 120), message: "Runner 认领异常：" + reason.slice(0, 120) };
  }
}

export async function closeRunnerClaim(env, task, toolCallId) {
  const empty = { claimed: false, received: 0, tokenExpired: false, degraded: false, streamComplete: false };
  try {
    if (!env?.TASKS || !ID_RE.test(String(toolCallId || ""))) return empty;
    const data = await (await post(taskRecordStub(env, task.userId, task.repo, task.taskId), "/claim/close", { toolCallId })).json();
    if (task.branch && task.branch !== "main") {
      const ownerTaskId = ID_RE.test(String(task.rootThreadId || "")) ? String(task.rootThreadId) : String(task.taskId);
      await post(branchOwnerStub(env, task.repo, task.branch), "/branch-lock/release", { userId: task.userId, repo: task.repo, taskId: ownerTaskId, branch: task.branch, leaseId: toolCallId, ttlMs: 60000 }).catch(() => {});
    }
    return {
      claimed: Boolean(data?.claimed),
      received: Number(data?.received) || 0,
      tokenExpired: Boolean(data?.tokenExpired),
      degraded: Boolean(data?.degraded),
      streamComplete: Boolean(data?.streamComplete),
    };
  } catch {
    return empty;
  }
}

function isRunnerPrincipal(principal, env) {
  const allowedNames = [env?.RUNNER_ACCESS_SERVICE_NAME, env?.RUNNER_ACCESS_CLIENT_ID].map(value => String(value || "")).filter(Boolean);
  return principal?.actorType === "service" && allowedNames.includes(String(principal?.serviceTokenName || ""));
}

async function resolveClaim(env, body) {
  const repo = String(body?.repo || ""), taskId = String(body?.task_id || ""), toolCallId = String(body?.tool_call_id || "");
  const claimId = String(body?.claim_id || ""), tenantKey = String(body?.tenant_key || ""), branch = String(body?.branch || "");
  if (!REPO_RE.test(repo) || !ID_RE.test(taskId) || !ID_RE.test(toolCallId) || !CLAIM_ID_RE.test(claimId) || !TENANT_KEY_RE.test(tenantKey) || !/^(?:main|code\/[A-Za-z0-9._/-]+)$/.test(branch) || branch.split("/").some(part => !part || part === "." || part === "..")) return null;
  const pointer = await (await pointerStub(env, tenantKey, claimId).fetch(TASK_URL + "/claim/pointer")).json().catch(() => null);
  if (!pointer || !pointer.userId || pointer.tenantKey !== tenantKey || pointer.claimId !== claimId || pointer.repo !== repo || pointer.taskId !== taskId || pointer.toolCallId !== toolCallId || pointer.branch !== branch) return null;
  return { pointer, claimId, tenantKey, toolCallId, stub: taskRecordStub(env, pointer.userId, pointer.repo, pointer.taskId) };
}

function runObject(result) {
  let value = result?.structuredContent || result?.content?.find((item) => item.type === "text")?.text || result;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return null; } }
  return value?.id ? value : value?.data?.id ? value.data : value?.run?.id ? value.run : null;
}

export function runMatchesClaim(run, { runId, repo, toolCallId }) {
  const fullName = run?.repository?.full_name;
  return Boolean(run)
    && Number.isSafeInteger(runId) && runId > 0
    && Number(run.id) === runId
    && typeof run.path === "string" && run.path === RUNNER_WORKFLOW_PATH
    && run.event === "workflow_dispatch"
    && run.head_branch === "main"
    && (run.status === "queued" || run.status === "in_progress")
    && Number(run.run_attempt) === 1
    && typeof toolCallId === "string" && toolCallId.length > 0
    && typeof run.display_title === "string" && run.display_title.startsWith("Workspace Exec " + toolCallId + " · ")
    && typeof repo === "string" && repo.length > 0
    && typeof fullName === "string" && fullName === repo;
}

export async function handleRunnerClaim(request, env, principal) {
  if (!isRunnerPrincipal(principal, env)) {
    const expectedName = String(env?.RUNNER_ACCESS_SERVICE_NAME || "");
    const clientId = String(env?.RUNNER_ACCESS_CLIENT_ID || "");
    const diagnostic = { principalType: String(principal?.actorType || "unknown"), serviceNameMatchesExpected: Boolean(expectedName && principal?.serviceTokenName === expectedName), serviceClientIdMatchesExpected: Boolean(clientId && principal?.serviceTokenName === clientId), expectedServiceTokenName: expectedName };
    console.warn("runner_principal_rejected", diagnostic);
    return json({ error: "runner_principal_required", ...diagnostic }, 403);
  }
  const body = await readJson(request);
  const resolved = await resolveClaim(env, body);
  if (!resolved) return json({ error: "claim_not_found" }, 404);
  const runId = Number(body.run_id);
  if (!Number.isSafeInteger(runId) || runId < 1 || Number(body.run_attempt) !== 1) return json({ error: "invalid_run_identity" }, 400);
  const task = await (await resolved.stub.fetch(TASK_URL + "/read")).json().catch(() => null);
  if (!task || task.taskId !== resolved.pointer.taskId || task.userId !== resolved.pointer.userId) return json({ error: "task_not_found" }, 404);
  const prior = await (await resolved.stub.fetch(TASK_URL + "/claim/read?tool_call_id=" + encodeURIComponent(resolved.toolCallId))).json().catch(() => null);
  if (prior?.claimed) {
    if (Number(prior.runId) !== runId) return json({ error: "claim_already_used" }, 409);
    if (Date.now() > Number(prior.tokenExpiresAt || 0)) return json({ error: "stream_token_expired" }, 410);
    const token = await deriveClaimToken(env, { toolCallId: resolved.toolCallId, claimId: resolved.claimId, runId, userId: resolved.pointer.userId });
    if (await sha256Hex(token) !== prior.tokenHash) return json({ error: "claim_replay_verification_failed" }, 409);
    return json({ token, expiresAt: new Date(prior.tokenExpiresAt).toISOString(), runId, runUrl: prior.runUrl || null, idempotent: true });
  }
  if (Date.now() > resolved.pointer.claimDeadline) return json({ error: "claim_window_expired" }, 410);
  let run;
  try {
    run = runObject(await callGithubMcpTool(env, "get_run", { repo: resolved.pointer.repo, run_id: runId }, { task }));
  } catch {
    return json({ error: "run_verification_unavailable" }, 502);
  }
  if (!runMatchesClaim(run, { runId, repo: resolved.pointer.repo, toolCallId: resolved.toolCallId })) return json({ error: "run_not_verified" }, 403);
  const token = await deriveClaimToken(env, { toolCallId: resolved.toolCallId, claimId: resolved.claimId, runId, userId: resolved.pointer.userId });
  const response = await post(resolved.stub, "/claim/accept", {
    toolCallId: resolved.toolCallId, claimId: resolved.claimId, userId: resolved.pointer.userId,
    runId, runCreatedAt: run.created_at, runUrl: run.html_url || null, tokenHash: await sha256Hex(token),
  });
  const accepted = await response.json().catch(() => ({}));
  if (!response.ok) return json({ error: accepted.error || "claim_rejected" }, response.status);
  return json({ token, expiresAt: accepted.expiresAt, runId: accepted.runId || runId, runUrl: run.html_url || null, idempotent: Boolean(accepted.alreadyClaimed) });
}

export async function handleRunnerEvents(request, env, principal) {
  if (!isRunnerPrincipal(principal, env)) return json({ error: "runner_principal_required" }, 403);
  const token = String(request.headers.get("authorization") || "").match(/^Bearer ([A-Za-z0-9_-]{32,})$/)?.[1];
  if (!token) return json({ error: "stream_token_required" }, 401);
  const body = await readJson(request);
  const resolved = await resolveClaim(env, body);
  if (!resolved) return json({ error: "claim_not_found" }, 404);
  const response = await post(resolved.stub, "/claim/ingest", {
    toolCallId: resolved.toolCallId, claimId: resolved.claimId, userId: resolved.pointer.userId,
    tokenHash: await sha256Hex(token), seq: body.seq, events: body.events,
    final: body.final === true, degraded: body.degraded === true,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return json(result, response.status);
  if (resolved.pointer.branch !== "main") {
    const ownerTaskId = ID_RE.test(String(resolved.pointer.ownerTaskId || "")) ? resolved.pointer.ownerTaskId : resolved.pointer.taskId;
    const lease = await post(branchOwnerStub(env, resolved.pointer.repo, resolved.pointer.branch), "/branch-lock/heartbeat", { userId: resolved.pointer.userId, repo: resolved.pointer.repo, taskId: ownerTaskId, branch: resolved.pointer.branch, leaseId: resolved.toolCallId, ttlMs: 60000 });
    if (!lease.ok) return json({ error: "runner_branch_owner_lease_lost" }, 409);
  }
  return json(result, response.status);
}