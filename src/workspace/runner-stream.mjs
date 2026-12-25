import { json, readJson } from "../shared/http.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";
import { taskRecordStub, runnerClaimPointerKey } from "../workflow/task-store.mjs";
import { CLAIM_WINDOW_MS, sha256Hex } from "../workflow/task-events.mjs";

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUNNER_WORKFLOW_PATH = ".github/workflows/workspace-runner.yml";
const TASK_URL = "https://task.internal";

function pointerStub(env, repo, taskId, toolCallId) {
  return env.TASKS.get(env.TASKS.idFromName(runnerClaimPointerKey(repo, taskId, toolCallId)));
}

function post(stub, path, body) {
  return stub.fetch(TASK_URL + path, { method: "POST", body: JSON.stringify(body) });
}

export async function registerRunnerClaim(env, task, toolCallId) {
  try {
    if (!env?.TASKS || !ID_RE.test(String(toolCallId || ""))) return false;
    const pointer = { userId: task.userId, repo: task.repo, taskId: task.taskId, toolCallId, claimDeadline: Date.now() + CLAIM_WINDOW_MS };
    if (!(await post(pointerStub(env, task.repo, task.taskId, toolCallId), "/claim/pointer", pointer)).ok) return false;
    return (await post(taskRecordStub(env, task.userId, task.repo, task.taskId), "/claim/register", { toolCallId })).ok;
  } catch {
    return false;
  }
}

export async function closeRunnerClaim(env, task, toolCallId) {
  try {
    if (!env?.TASKS || !ID_RE.test(String(toolCallId || ""))) return { received: 0 };
    return await (await post(taskRecordStub(env, task.userId, task.repo, task.taskId), "/claim/close", { toolCallId })).json();
  } catch {
    return { received: 0 };
  }
}

function isRunnerPrincipal(principal, env) {
  const name = String(env?.RUNNER_ACCESS_SERVICE_NAME || "");
  return principal?.actorType === "service" && Boolean(name) && principal.serviceTokenName === name;
}

async function resolveClaim(env, body) {
  const repo = String(body?.repo || ""), taskId = String(body?.task_id || ""), toolCallId = String(body?.tool_call_id || "");
  if (!REPO_RE.test(repo) || !ID_RE.test(taskId) || !ID_RE.test(toolCallId)) return null;
  const pointer = await (await pointerStub(env, repo, taskId, toolCallId).fetch(TASK_URL + "/claim/pointer")).json().catch(() => null);
  if (!pointer || pointer.repo !== repo || pointer.taskId !== taskId || pointer.toolCallId !== toolCallId) return null;
  return { pointer, toolCallId, stub: taskRecordStub(env, pointer.userId, pointer.repo, pointer.taskId) };
}

function runObject(result) {
  let value = result?.structuredContent || result?.content?.find((item) => item.type === "text")?.text || result;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return null; } }
  return value?.id ? value : value?.data?.id ? value.data : value?.run?.id ? value.run : null;
}

export function runMatchesClaim(run, { runId, repo, toolCallId }) {
  const fullName = run?.repository?.full_name;
  return Boolean(run)
    && Number(run.id) === runId
    && String(run.path || "").startsWith(RUNNER_WORKFLOW_PATH)
    && run.event === "workflow_dispatch"
    && run.head_branch === "main"
    && (run.status === "queued" || run.status === "in_progress")
    && Number(run.run_attempt || 1) === 1
    && String(run.display_title || "").startsWith("Workspace Exec " + toolCallId + " · ")
    && (!fullName || fullName === repo);
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function handleRunnerClaim(request, env, principal) {
  if (!isRunnerPrincipal(principal, env)) return json({ error: "runner_principal_required" }, 403);
  const body = await readJson(request);
  const resolved = await resolveClaim(env, body);
  if (!resolved) return json({ error: "claim_not_found" }, 404);
  if (Date.now() > resolved.pointer.claimDeadline) return json({ error: "claim_window_expired" }, 410);
  const runId = Number(body.run_id);
  if (!Number.isSafeInteger(runId) || runId < 1 || Number(body.run_attempt) !== 1) return json({ error: "invalid_run_identity" }, 400);
  const task = await (await resolved.stub.fetch(TASK_URL + "/read")).json().catch(() => null);
  if (!task || task.taskId !== resolved.pointer.taskId) return json({ error: "task_not_found" }, 404);
  let run;
  try {
    run = runObject(await callGithubMcpTool(env, "get_run", { repo: resolved.pointer.repo, run_id: runId }, { task }));
  } catch {
    return json({ error: "run_verification_unavailable" }, 502);
  }
  if (!runMatchesClaim(run, { runId, repo: resolved.pointer.repo, toolCallId: resolved.toolCallId })) return json({ error: "run_not_verified" }, 403);
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const response = await post(resolved.stub, "/claim/accept", { toolCallId: resolved.toolCallId, runId, runCreatedAt: run.created_at, tokenHash: await sha256Hex(token) });
  const accepted = await response.json().catch(() => ({}));
  if (!response.ok) return json({ error: accepted.error || "claim_rejected" }, response.status);
  return json({ token, expiresAt: accepted.expiresAt });
}

export async function handleRunnerEvents(request, env, principal) {
  if (!isRunnerPrincipal(principal, env)) return json({ error: "runner_principal_required" }, 403);
  const token = String(request.headers.get("authorization") || "").match(/^Bearer ([A-Za-z0-9_-]{32,})$/)?.[1];
  if (!token) return json({ error: "stream_token_required" }, 401);
  const body = await readJson(request);
  const resolved = await resolveClaim(env, body);
  if (!resolved) return json({ error: "claim_not_found" }, 404);
  const response = await post(resolved.stub, "/claim/ingest", { toolCallId: resolved.toolCallId, tokenHash: await sha256Hex(token), seq: body.seq, events: body.events });
  return json(await response.json().catch(() => ({})), response.status);
}
