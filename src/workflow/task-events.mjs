// Durable per-task event log kept inside TaskRecord storage (keys "ev:<seq>").
export const EVENT_RETENTION = 5000;
export const CLAIM_WINDOW_MS = 30 * 60 * 1000;
export const STREAM_TOKEN_TTL_MS = 15 * 60 * 1000;
export const EVENT_TYPES = new Set(["status", "step", "ci", "deploy", "exec.started", "exec.finished", "command.started", "output", "command.finished", "stream.warning", "tool.mounted", "tool.mount.failed", "tool.call.started", "tool.call.finished", "tool.call.deduplicated", "tool.approval.requested", "tool.approval.approved", "tool.approval.rejected", "tool.approval.resolved", "router.classified", "task.spawned", "assistant.delta", "turn.stage", "chat.turn.finished"]);

// Event kind taxonomy (segment 3, invariant 4): every stored event
// carries a top-level kind so model text is never confused with
// system/action/result facts. plan = the plan sentence phase,
// model = assistant text, action = a tool/exec/approval request
// starts, result = it settles, system = everything else. The
// frontend mirrors this table only to infer kind for legacy events
// stored before kinds existed (read-only inference, no dual write).
export const EVENT_KINDS = ["plan", "action", "result", "model", "system"];
const ACTION_TYPES = new Set(["tool.call.started", "exec.started", "command.started", "tool.approval.requested"]);
const RESULT_TYPES = new Set(["tool.call.finished", "exec.finished", "command.finished", "output", "tool.call.deduplicated", "tool.approval.approved", "tool.approval.rejected", "tool.approval.resolved", "ci", "deploy"]);
export function eventKindFor(type, data = {}) {
  if (type === "assistant.delta") return "model";
  if (type === "turn.stage") return data?.stage === "model_generating" ? "plan" : "system";
  if (ACTION_TYPES.has(type)) return "action";
  if (RESULT_TYPES.has(type)) return "result";
  return "system";
}
const MAX_LINE = 2000;
const MAX_LINES = 200;
const META_KEY = "evMeta";
const eventKey = (seq) => "ev:" + String(seq).padStart(12, "0");

function clip(value, max = MAX_LINE) {
  return String(value ?? "").slice(0, max);
}

export function sanitizeEvent(raw, at = new Date().toISOString()) {
  if (!raw || typeof raw !== "object" || !EVENT_TYPES.has(raw.type)) return null;
  const data = raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : {};
  const clean = {};
  for (const [key, value] of Object.entries(data).slice(0, 24)) {
    if (["approvalCard", "pendingAction", "modelUsed", "generatedFiles"].includes(key) && value && typeof value === "object") {
      // Structured terminal payloads (approval card / pending action)
      // ride the event log so a reconnecting client can render the
      // exact card; size-capped, already secret-redacted upstream.
      try { const raw = JSON.stringify(value); if (raw.length <= 24000) clean[key] = JSON.parse(raw); } catch {}
      continue;
    }
    if (key === "reply") { clean[key] = clip(value, 8000); continue; }
    if (key === "lines" && Array.isArray(value)) clean.lines = value.slice(0, MAX_LINES).map((line) => clip(line));
    else if (key === "target" && value && typeof value === "object" && !Array.isArray(value)) {
      const targetClean = {};
      for (const tk of ["repo", "pr_number", "branch", "path", "ref", "run_id"]) {
        const tv = value[tk];
        if (tv === null || tv === undefined) continue;
        if (typeof tv === "number" || typeof tv === "boolean") targetClean[tk] = tv;
        else targetClean[tk] = clip(tv, 200);
      }
      clean.target = targetClean;
    }
    else if (key === "outcome" && value && typeof value === "object" && !Array.isArray(value)) {
      const outcomeClean = {};
      for (const okKey of ["pr_number", "pr_state", "merged"]) {
        const ov = value[okKey];
        if (ov === null || ov === undefined) continue;
        if (typeof ov === "number" || typeof ov === "boolean") outcomeClean[okKey] = ov;
        else outcomeClean[okKey] = clip(ov, 64);
      }
      if (Array.isArray(value.prs)) {
        outcomeClean.prs = value.prs.slice(0, 20).map((p) => ({
          ...(Number.isInteger(Number(p?.pr_number)) ? { pr_number: Number(p.pr_number) } : {}),
          ...(p?.pr_state ? { pr_state: clip(p.pr_state, 32) } : {}),
          merged: Boolean(p?.merged),
        }));
      }
      clean.outcome = outcomeClean;
    }
    else if (Array.isArray(value)) clean[key] = value.slice(0, 50).map((item) => clip(item, 300));
    else if (value === null || typeof value === "number" || typeof value === "boolean") clean[key] = value;
    else clean[key] = clip(value, 500);
  }
  return { type: raw.type, kind: eventKindFor(raw.type, data), at: typeof raw.at === "string" && raw.at ? clip(raw.at, 40) : at, data: clean };
}

export async function appendEvents(storage, events) {
  const meta = (await storage.get(META_KEY)) || { firstSeq: 1, lastSeq: 0 };
  const stored = [];
  for (const raw of events) {
    const event = sanitizeEvent(raw);
    if (!event) continue;
    meta.lastSeq += 1;
    const entry = { seq: meta.lastSeq, ...event };
    await storage.put(eventKey(entry.seq), entry);
    stored.push(entry);
  }
  while (meta.lastSeq - meta.firstSeq + 1 > EVENT_RETENTION) {
    await storage.delete?.(eventKey(meta.firstSeq));
    meta.firstSeq += 1;
  }
  if (stored.length) await storage.put(META_KEY, meta);
  return stored;
}

export async function readEvents(storage, after = 0, limit = 1000) {
  const meta = (await storage.get(META_KEY)) || { firstSeq: 1, lastSeq: 0 };
  const start = Math.max(meta.firstSeq, Math.max(0, Number(after) || 0) + 1);
  const end = Math.min(meta.lastSeq, start + Math.max(1, Math.min(limit, 1000)) - 1);
  const events = [];
  for (let seq = start; seq <= end; seq++) {
    const event = await storage.get(eventKey(seq));
    if (event) events.push(event);
  }
  return { events, lastSeq: meta.lastSeq, truncated: Number(after) + 1 < meta.firstSeq };
}

export async function clearEvents(storage) {
  const meta = await storage.get(META_KEY);
  if (!meta) return;
  for (let seq = meta.firstSeq; seq <= meta.lastSeq; seq++) await storage.delete?.(eventKey(seq));
  await storage.delete?.(META_KEY);
}

function stepKey(step, index) {
  return String(step?.id || index);
}

export function taskChangeEvents(current, next, nowMs = Date.now()) {
  const events = [];
  if (current.status !== next.status) {
    const since = Date.parse(current.statusChangedAt || current.updatedAt || current.createdAt || "");
    events.push({ type: "status", data: { from: current.status || null, to: next.status, durationMs: Number.isFinite(since) ? Math.max(0, nowMs - since) : null } });
  }
  const prevSteps = new Map((Array.isArray(current.steps) ? current.steps : []).map((step, i) => [stepKey(step, i), step]));
  (Array.isArray(next.steps) ? next.steps : []).forEach((step, i) => {
    const before = prevSteps.get(stepKey(step, i));
    if (before?.status === step?.status) return;
    events.push({ type: "step", data: { id: stepKey(step, i), title: step?.title || "", status: step?.status || "pending", durationMs: Number.isFinite(step?.durationMs) ? step.durationMs : null } });
  });
  const ci0 = current.ci || {}, ci1 = next.ci || {};
  if (ci1.status && (ci0.status !== ci1.status || ci0.conclusion !== ci1.conclusion)) {
    events.push({ type: "ci", data: { status: ci1.status, conclusion: ci1.conclusion || null, runUrl: ci1.runUrl || ci1.url || null } });
  }
  if (next.deployStatus && current.deployStatus !== next.deployStatus) {
    events.push({ type: "deploy", data: { status: next.deployStatus, versionId: next.deployedVersionId || null, runUrl: next.deployRunUrl || null } });
  }
  return events;
}

const TERMINAL = new Set(["AWAITING_APPROVAL", "CANCELLED", "FAILED", "DELIVERED", "BLOCKED", "TIMED_OUT", "PARTIALLY_DELIVERED", "EXPIRED"]);
const CHAT_TURN_ACTIVE = new Set(["queued", "planning", "model_turn", "tool_call", "executing", "verifying"]);
export function streamFinished(task) {
  if (!task) return true;
  // A live chat turn keeps the stream open whatever the task status is;
  // awaiting_approval / terminal chat turns finish it (the decision
  // path reopens the stream before executing).
  if (CHAT_TURN_ACTIVE.has(task.chatTurn?.state)) return false;
  if (task.status === "CHAT") return true;
  return TERMINAL.has(task.status) && task.deployStatus !== "pending" && task.ci?.status !== "pending";
}

export function sseFrame(event) {
  return "id: " + event.seq + "\nevent: task\ndata: " + JSON.stringify(event) + "\n\n";
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text ?? "")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Runner claim state lives in the task's own TaskRecord under "claim:<toolCallId>".
export async function registerClaim(storage, body, nowMs = Date.now()) {
  const claim = {
    toolCallId: body.toolCallId, claimId: body.claimId || null, userId: body.userId || null,
    dispatchedAt: nowMs, claimDeadline: nowMs + CLAIM_WINDOW_MS, claimed: false, runId: null,
    tokenHash: null, tokenExpiresAt: null, closed: false, lastBatch: 0, received: 0,
    tokenExpired: false, degraded: false, streamComplete: false,
  };
  await storage.put("claim:" + body.toolCallId, claim);
  return claim;
}

export async function acceptClaim(storage, body, nowMs = Date.now()) {
  const claim = await storage.get("claim:" + body.toolCallId);
  if (!claim) return { status: 404, error: "claim_not_found" };
  if ((claim.claimId && claim.claimId !== body.claimId) || (claim.userId && body.userId && claim.userId !== body.userId)) {
    return { status: 403, error: "claim_identity_mismatch" };
  }
  if (claim.claimed) {
    if (Number(claim.runId) === Number(body.runId) && claim.tokenHash === body.tokenHash) return { status: 200, alreadyClaimed: true, expiresAt: new Date(claim.tokenExpiresAt).toISOString(), runId: claim.runId, runUrl: claim.runUrl || null };
    return { status: 409, error: "claim_already_used" };
  }
  if (claim.closed || nowMs > claim.claimDeadline) return { status: 410, error: "claim_window_expired" };
  const runCreatedMs = Date.parse(body.runCreatedAt || "");
  if (!Number.isFinite(runCreatedMs) || runCreatedMs < claim.dispatchedAt - 5000) return { status: 409, error: "run_predates_dispatch" };
  const next = { ...claim, claimed: true, runId: body.runId, runUrl: body.runUrl || null, tokenHash: body.tokenHash, tokenExpiresAt: nowMs + STREAM_TOKEN_TTL_MS };
  await storage.put("claim:" + body.toolCallId, next);
  return { status: 200, expiresAt: new Date(next.tokenExpiresAt).toISOString(), runId: next.runId };
}

export async function verifyClaimBatch(storage, body, nowMs = Date.now()) {
  const claim = await storage.get("claim:" + body.toolCallId);
  if (!claim?.claimed || !claim.tokenHash || claim.tokenHash !== body.tokenHash) return { status: 401, error: "stream_token_invalid" };
  if ((claim.claimId && body.claimId && claim.claimId !== body.claimId) || (claim.userId && body.userId && claim.userId !== body.userId)) {
    return { status: 403, error: "claim_identity_mismatch" };
  }
  if (claim.closed || nowMs > claim.tokenExpiresAt) {
    const expired = nowMs > claim.tokenExpiresAt;
    await storage.put("claim:" + body.toolCallId, { ...claim, degraded: true, tokenExpired: Boolean(claim.tokenExpired || expired) });
    return { status: 410, error: "stream_token_expired" };
  }
  const seq = Number(body.seq);
  if (!Number.isInteger(seq) || seq < 1) return { status: 400, error: "invalid_batch_seq" };
  if (seq <= claim.lastBatch) return { status: 200, duplicate: true, claim };
  return { status: 200, claim: { ...claim, lastBatch: seq } };
}

export const RUNNER_EVENT_TYPES = new Set(["command.started", "output", "command.finished"]);

export async function closeClaim(storage, toolCallId) {
  const claim = await storage.get("claim:" + toolCallId);
  if (!claim) return { claimed: false, received: 0, tokenExpired: false, degraded: false, streamComplete: false };
  await storage.put("claim:" + toolCallId, { ...claim, closed: true, tokenHash: null });
  return {
    claimed: Boolean(claim.claimed),
    received: claim.received || 0,
    tokenExpired: Boolean(claim.tokenExpired),
    degraded: Boolean(claim.degraded),
    streamComplete: Boolean(claim.streamComplete),
  };
}