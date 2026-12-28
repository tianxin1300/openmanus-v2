import { assertTransition, assertChatTurnTransition, isChatTurnActive, isChatTurnTerminal, CHAT_TURN_STATES } from "./state-machine.mjs";
import { finalizeWorkspaceExec } from "../workspace/runner-alarm.mjs";
import { assertImmutableTaskPatch, deriveCorrelationId } from "../contracts/v1/execution-context.mjs";
import { appendEvents, readEvents, clearEvents, taskChangeEvents, streamFinished, sseFrame, registerClaim, acceptClaim, verifyClaimBatch, closeClaim, RUNNER_EVENT_TYPES } from "./task-events.mjs";
import { scheduleTaskAlarm, clearTaskAlarm, clearAllTaskAlarms, takeDueTaskAlarm } from "./alarm-scheduler.mjs";
const ALARM_SKIP_STATUSES = new Set(["CHAT", "AWAITING_APPROVAL", "CANCELLED", "FAILED", "DELIVERED", "BLOCKED", "TIMED_OUT", "PARTIALLY_DELIVERED", "EXPIRED"]);
// Chat lane: active chatTurn without a fresh step lease gets an immediate alarm; the lease prevents double-running a round.
const chatLeaseFresh = (task) => Number(task?.chatTurn?.leaseUntil) > Date.now();
async function syncChatAlarm(storage, task) {
  // Step-retry backoff (retryAt) wins over the immediate schedule.
  if (isChatTurnActive(task?.chatTurn?.state) && !chatLeaseFresh(task)) await scheduleTaskAlarm(storage, "chat", Number(task.chatTurn.retryAt) > Date.now() ? Number(task.chatTurn.retryAt) : Date.now() + 1);
  else if (!isChatTurnActive(task?.chatTurn?.state)) await clearTaskAlarm(storage, "chat");
}
function chatTurnPatchError(current, next) {
  if (!next) return null;
  if (!CHAT_TURN_STATES.includes(next.state)) return "invalid_chat_turn_state:" + next.state;
  const prev = current?.chatTurn;
  if (!prev || prev.state === next.state) return null;
  if (next.state === "queued" && (isChatTurnTerminal(prev.state) || prev.state === "awaiting_approval")) return null;
  if (prev.turnId && next.turnId && prev.turnId !== next.turnId) {
    return next.state === "queued" || !isChatTurnActive(prev.state) ? null : "invalid_chat_turn_transition:" + prev.state + "->" + next.state + ":new_turn";
  }
  try { assertChatTurnTransition(prev.state, next.state); return null; } catch (err) { return err.message; }
}
// Server-assigned monotonic message sequence. The DO is the single writer, so
// seq is the one ordering truth; `at` is display-only. A late message from an
// old turn anchors to its turn's user message (+0.5) instead of jumping to
// the bottom under newer turns. Missing/invalid `at` is stamped here with
// actual persistence time (last hop), never left blank.
export function assignMessageSeq(messages, nowIso = new Date().toISOString()) {
  if (!Array.isArray(messages)) return messages;
  let maxSeq = 0;
  const turnAnchor = new Map();
  for (const m of messages) {
    if (Number.isFinite(m?.seq)) { maxSeq = Math.max(maxSeq, m.seq); if (m.turnId && m.role === "user") turnAnchor.set(m.turnId, m.seq); }
  }
  return messages.map((m, index) => {
    if (!m || typeof m !== "object") return m;
    const at = typeof m.at === "string" && Number.isFinite(Date.parse(m.at)) ? m.at : nowIso;
    if (Number.isFinite(m.seq)) return at === m.at ? m : { ...m, at };
    let seq;
    if (m.turnId && turnAnchor.has(m.turnId)) seq = turnAnchor.get(m.turnId) + 0.5;
    else { seq = Math.max(maxSeq, index) + 1; if (m.turnId && m.role === "user") turnAnchor.set(m.turnId, seq); }
    maxSeq = Math.max(maxSeq, seq);
    return { ...m, at, seq };
  });
}
export class TaskRecord {
  constructor(state, env) { this.state = state; this.env = env; this.subscribers = new Set(); this.heartbeat = null; }
  async publish(events) {
    const stored = await appendEvents(this.state.storage, events);
    if (!this.subscribers.size) return stored;
    const task = await this.state.storage.get("task");
    for (const sub of this.subscribers) {
      if (!sub.ready) { sub.dirty = true; continue; }
      for (const event of stored) if (event.seq > sub.lastSeq) { this.send(sub, sseFrame(event)); sub.lastSeq = event.seq; }
      // Live subscribers opened before enqueue (12:25 death): end only on a published chat.turn.finished.
      if (sub.live ? stored.some((event) => event.type === "chat.turn.finished") : streamFinished(task)) this.endStream(sub);
    }
    return stored;
  }
  send(sub, text) { sub.writer.write(new TextEncoder().encode(text)).catch(() => this.dropStream(sub)); }
  dropStream(sub) { this.subscribers.delete(sub); if (!this.subscribers.size && this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; } }
  endStream(sub) { this.send(sub, "event: end\ndata: {}\n\n"); sub.writer.close().catch(() => {}); this.dropStream(sub); }
  openStream(after, live = false) {
    const { readable, writable } = new TransformStream();
    const sub = { writer: writable.getWriter(), lastSeq: after, ready: false, dirty: false, live: Boolean(live) };
    this.subscribers.add(sub);
    this.heartbeat ||= setInterval(() => { for (const s of this.subscribers) this.send(s, ": ping\n\n"); }, 15000);
    this.heartbeat.unref?.();
    this.send(sub, "retry: 3000\n\n");
    (async () => {
      for (;;) {
        sub.dirty = false;
        const page = await readEvents(this.state.storage, sub.lastSeq);
        for (const event of page.events) { this.send(sub, sseFrame(event)); sub.lastSeq = event.seq; }
        if (!page.events.length && !sub.dirty) break;
      }
      sub.ready = true;
      if (!sub.live && streamFinished(await this.state.storage.get("task"))) this.endStream(sub);
    })().catch(() => this.dropStream(sub));
    return new Response(readable, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.endsWith("/workspace-exec/read")) {
      const toolCallId = url.searchParams.get("tool_call_id") || "";
      const current = await this.state.storage.get("workspaceExec");
      if (!current || current.toolCallId !== toolCallId) return Response.json({ error: "workspace_exec_not_found" }, { status: 404 });
      return Response.json(current);
    }
    if (request.method === "GET" && url.pathname.endsWith("/events")) {
      const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
      if (url.searchParams.get("stream") === "1") return this.openStream(after, url.searchParams.get("live") === "1");
      return Response.json(await readEvents(this.state.storage, after));
    }
    if (request.method === "GET" && url.pathname.endsWith("/branch-lock/read")) return Response.json((await this.state.storage.get("branchOwnerLease")) ?? null);
    if (request.method === "GET" && url.pathname.endsWith("/claim/pointer")) return Response.json((await this.state.storage.get("claimPointer")) ?? null);
    if (request.method === "GET" && url.pathname.endsWith("/claim/read")) {
      const toolCallId = url.searchParams.get("tool_call_id") || "";
      return Response.json((await this.state.storage.get("claim:" + toolCallId)) ?? null);
    }
    if (request.method === "GET" && url.pathname.endsWith("/index/list")) return Response.json({ tasks: (await this.state.storage.get("index")) ?? [] });
    if (request.method === "GET" && url.pathname.endsWith("/index/catalog")) {
      let taskIds = (await this.state.storage.get("catalog")) ?? null;
      if (!Array.isArray(taskIds)) {
        taskIds = [...new Set(((await this.state.storage.get("index")) ?? []).map((item) => item?.taskId).filter(Boolean))];
        if (url.searchParams.get("readOnly") !== "1") await this.state.storage.put("catalog", taskIds);
      }
      return Response.json({ taskIds });
    }
    if (url.pathname.endsWith("/index/catalog/register")) {
      const body = await request.json();
      if (typeof body?.taskId !== "string" || !body.taskId) return Response.json({ error: "invalid_catalog_entry" }, { status: 400 });
      const taskIds = (await this.state.storage.get("catalog")) ?? [];
      if (!taskIds.includes(body.taskId)) taskIds.push(body.taskId);
      await this.state.storage.put("catalog", taskIds);
      return Response.json({ ok: true, count: taskIds.length });
    }
    if (url.pathname.endsWith("/index/replace")) {
      const body = await request.json();
      if (!Array.isArray(body?.tasks) || body.tasks.some((item) => !item || typeof item.taskId !== "string" || !item.taskId)) {
        return Response.json({ error: "invalid_index_rebuild" }, { status: 400 });
      }
      const tasks = [...body.tasks].sort((a, b) => {
        const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
        return pinDiff !== 0 ? pinDiff : String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
      });
      await this.state.storage.put("index", tasks);
      return Response.json({ ok: true, count: tasks.length });
    }
    if (request.method === "GET" && url.pathname.endsWith("/settings/read")) return Response.json((await this.state.storage.get("settings")) ?? null);
    if (request.method === "GET") {
      const stored = (await this.state.storage.get("task")) ?? null;
      if (!stored) return Response.json(null);
      return Response.json({
        ...stored,
        ref: stored.ref || stored.executionContext?.ref || "main",
        parentTaskId: stored.parentTaskId ?? stored.executionContext?.parent_task_id ?? null,
        correlationId: stored.correlationId || (stored.taskId ? deriveCorrelationId({ taskId: stored.taskId, parentContext: stored.executionContext }) : null),
        auditState: stored.auditState || (stored.status === "PARTIALLY_DELIVERED" ? "partial" : "complete"),
      });
    }
    if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
    if (url.pathname.endsWith("/events/append")) {
      const body = await request.json().catch(() => ({}));
      const stored = await this.publish(Array.isArray(body?.events) ? body.events : []);
      return Response.json({ appended: stored.length, lastSeq: stored.at(-1)?.seq ?? null });
    }
    if (url.pathname.endsWith("/branch-lock/acquire") || url.pathname.endsWith("/branch-lock/heartbeat") || url.pathname.endsWith("/branch-lock/release")) {
      const body = await request.json().catch(() => ({}));
      const valid = typeof body.userId === "string" && body.userId && typeof body.repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(body.repo) && typeof body.taskId === "string" && body.taskId && typeof body.branch === "string" && /^code\/[A-Za-z0-9._/-]{1,160}$/.test(body.branch) && !body.branch.split("/").some((part) => !part || part === "." || part === "..") && typeof body.leaseId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(body.leaseId);
      if (!valid) return Response.json({ error: "branch_lock_identity_invalid" }, { status: 400 });
      const now = Date.now(), current = await this.state.storage.get("branchOwnerLease");
      const sameOwner = current && current.userId === body.userId && current.repo === body.repo && current.taskId === body.taskId && current.branch === body.branch && current.leaseId === body.leaseId;
      if (url.pathname.endsWith("/branch-lock/release")) {
        if (!sameOwner) return Response.json({ error: "branch_lock_owner_mismatch" }, { status: 409 });
        await this.state.storage.delete("branchOwnerLease");
        await clearTaskAlarm(this.state.storage, "branch-lease");
        return Response.json({ ok: true, released: true });
      }
      if (url.pathname.endsWith("/branch-lock/heartbeat")) {
        if (!sameOwner || !Number.isFinite(current.expiresAt) || current.expiresAt <= now) return Response.json({ error: "branch_lock_lease_expired" }, { status: 409 });
      } else if (current && current.expiresAt > now && !sameOwner) {
        return Response.json({ error: "branch_lock_owned_by_another_task" }, { status: 409 });
      }
      const ttlMs = Number(body.ttlMs);
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 10000 || ttlMs > 120000) return Response.json({ error: "branch_lock_ttl_invalid" }, { status: 400 });
      const lease = { userId: body.userId, repo: body.repo, taskId: body.taskId, branch: body.branch, leaseId: body.leaseId, expiresAt: now + ttlMs };
      await this.state.storage.put("branchOwnerLease", lease);
      if (typeof this.state.storage.setAlarm === "function") await scheduleTaskAlarm(this.state.storage, "branch-lease", lease.expiresAt);
      return Response.json({ ok: true, ...lease });
    }
    if (url.pathname.endsWith("/claim/pointer")) {
      const body = await request.json().catch(() => ({}));
      if (!body?.userId || !body?.tenantKey || !body?.claimId || !body?.repo || !body?.taskId || !body?.toolCallId) {
        return Response.json({ error: "invalid_claim_pointer" }, { status: 400 });
      }
      const existing = await this.state.storage.get("claimPointer");
      const conflict = existing && Date.now() < existing.claimDeadline
        && (existing.userId !== body.userId || existing.tenantKey !== body.tenantKey || existing.claimId !== body.claimId
          || existing.repo !== body.repo || existing.taskId !== body.taskId || existing.toolCallId !== body.toolCallId);
      if (conflict) return Response.json({ error: "claim_pointer_conflict" }, { status: 409 });
      await this.state.storage.put("claimPointer", body);
      return Response.json({ ok: true });
    }
    if (url.pathname.endsWith("/claim/register")) {
      const body = await request.json();
      const existing = await this.state.storage.get("claim:" + body.toolCallId);
      if (existing && !existing.closed) {
        if (existing.claimId === body.claimId && existing.userId === body.userId) return Response.json(existing);
        return Response.json({ error: "runner_claim_already_registered" }, { status: 409 });
      }
      return Response.json(await registerClaim(this.state.storage, body));
    }
    if (url.pathname.endsWith("/claim/close")) return Response.json(await closeClaim(this.state.storage, (await request.json())?.toolCallId));
    if (url.pathname.endsWith("/workspace-exec/start")) {
      const body = await request.json().catch(() => ({}));
      const task = await this.state.storage.get("task");
      if (!task || task.taskId !== body.taskId || task.repo !== body.repo || !body.toolCallId || !/^mcp-[0-9a-f]{48}$/.test(String(body.requestId || "")) || !/^(?:main|code\/[A-Za-z0-9._/-]+)$/.test(String(body.branch || "")) || String(body.branch || "").split("/").some((part) => !part || part === "." || part === "..") || !/^[0-9a-f]{40}$/.test(String(body.snapshotSha || "")) || typeof body.readOnly !== "boolean") return Response.json({ error: "workspace_exec_identity_invalid" }, { status: 400 });
      const current = await this.state.storage.get("workspaceExec");
      if (task.status === "CANCELLED") return Response.json({ error: "task_cancelled" }, { status: 409 });
      if (current?.status === "pending") {
        if (current.toolCallId === body.toolCallId) {
          if (current.argsFingerprint && body.argsFingerprint && current.argsFingerprint !== body.argsFingerprint) return Response.json({ error: "idempotency_key_conflict" }, { status: 409 });
          return Response.json({ ok: true, alreadyStarted: true, status: current.status, requestId: current.requestId });
        }
        return Response.json({ error: "workspace_exec_already_pending", activeToolCallId: current.toolCallId }, { status: 409 });
      }
      const now = Date.now();
      const timeoutMs = Number(body.timeoutMs);
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) return Response.json({ error: "workspace_exec_timeout_invalid" }, { status: 400 });
      const state = { status: "pending", phase: "wait_claim", repo: task.repo, taskId: task.taskId, toolCallId: body.toolCallId, requestId: body.requestId, branch: body.branch, snapshotSha: body.snapshotSha, readOnly: body.readOnly === true, idempotencyKey: body.idempotencyKey || null, argsFingerprint: body.argsFingerprint || null, startedAt: now, deadlineAt: now + timeoutMs + 45000, attempts: 0, runId: null, runUrl: null };
      await this.state.storage.put("workspaceExec", state);
      await scheduleTaskAlarm(this.state.storage, "workspace", now + 1000);
      return Response.json({ ok: true, status: state.status, alreadyStarted: false });
    }
    if (url.pathname.endsWith("/workspace-exec/cancel")) {
      const current = await this.state.storage.get("workspaceExec");
      if (!current || current.status !== "pending") return Response.json({ ok: true, active: false, runId: current?.runId || null, toolCallId: current?.toolCallId || null });
      const next = await finalizeWorkspaceExec({ storage: this.state.storage, state: current, status: "cancelled", error: "task_stopped_by_user" }); await clearTaskAlarm(this.state.storage, "workspace");
      return Response.json({ ok: true, active: true, runId: current.runId || null, runUrl: current.runUrl || null, toolCallId: current.toolCallId, state: next }); }
    if (url.pathname.endsWith("/workspace-exec/finish")) {
      const body = await request.json().catch(() => ({}));
      const current = await this.state.storage.get("workspaceExec");
      if (!current || current.toolCallId !== body.toolCallId) return Response.json({ error: "workspace_exec_not_found" }, { status: 404 });
      if (current.status !== "pending") return Response.json(current);
      const terminalStatus = ["completed", "failed", "timed_out", "cancelled"].includes(body.status) ? body.status : "failed";
      const next = await finalizeWorkspaceExec({ storage: this.state.storage, state: current,
        status: terminalStatus, error: body.error || null });
      await clearTaskAlarm(this.state.storage, "workspace");
      return Response.json(next);
    }
    if (url.pathname.endsWith("/claim/accept")) {
      const body = await request.json();
      const result = await acceptClaim(this.state.storage, body);
      if (result.status === 200 && !result.alreadyClaimed) {
        const current = await this.state.storage.get("workspaceExec");
        if (current?.status === "pending" && current.toolCallId === body.toolCallId) {
          await this.state.storage.put("workspaceExec", { ...current, phase: "get_run", runId: Number(result.runId), runUrl: body.runUrl || null, attempts: 0 });
          await scheduleTaskAlarm(this.state.storage, "workspace", Date.now() + 1000);
        }
      }
      return Response.json(result, { status: result.status });
    }
    if (url.pathname.endsWith("/claim/ingest")) {
      const body = await request.json().catch(() => ({}));
      const check = await verifyClaimBatch(this.state.storage, body);
      if (check.status !== 200 || check.duplicate) return Response.json({ ok: check.status === 200, duplicate: Boolean(check.duplicate), error: check.error }, { status: check.status });
      const events = (Array.isArray(body.events) ? body.events : []).slice(0, 100).filter((event) => RUNNER_EVENT_TYPES.has(event?.type))
        .map((event) => ({ ...event, data: { ...(event.data || {}), toolCallId: body.toolCallId } }));
      const stored = await this.publish(events);
      const degraded = Boolean(check.claim.degraded || body.degraded);
      const streamComplete = Boolean(check.claim.streamComplete || (body.final === true && !degraded));
      await this.state.storage.put("claim:" + body.toolCallId, { ...check.claim, degraded, streamComplete, received: (check.claim.received || 0) + stored.length });
      return Response.json({ ok: true, appended: stored.length });
    }
    if (url.pathname.endsWith("/settings/write")) {
      const next = await request.json();
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        return Response.json({ error: "invalid_settings" }, { status: 400 });
      }
      await this.state.storage.put("settings", next);
      return Response.json(next);
    }
    if (url.pathname.endsWith("/index/upsert")) {
      const entry = await request.json();
      if (!entry || typeof entry.taskId !== "string" || !entry.taskId) {
        return Response.json({ error: "invalid_index_entry" }, { status: 400 });
      }
      const existing = (await this.state.storage.get("index")) ?? [];
      const merged = [entry, ...existing.filter((item) => item && item.taskId !== entry.taskId && (!entry.upgradedFromThreadId || item.taskId !== entry.upgradedFromThreadId))]
        .sort((a, b) => {
          const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
          if (pinDiff !== 0) return pinDiff;
          return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
        });
      const catalog = ((await this.state.storage.get("catalog")) ?? []).filter((taskId) => !entry.upgradedFromThreadId || taskId !== entry.upgradedFromThreadId);
      if (!catalog.includes(entry.taskId)) catalog.push(entry.taskId);
      await this.state.storage.put("catalog", catalog);
      await this.state.storage.put("index", merged);
      return Response.json({ ok: true, count: merged.length });
    }
    if (url.pathname.endsWith("/index/remove")) {
      const body = await request.json();
      const existing = (await this.state.storage.get("index")) ?? [];
      const next = existing.filter((item) => item && item.taskId !== body?.taskId);
      const catalog = (await this.state.storage.get("catalog")) ?? [];
      await this.state.storage.put("catalog", catalog.filter((taskId) => taskId !== body?.taskId));
      await this.state.storage.put("index", next);
      return Response.json({ ok: true, count: next.length });
    }
    if (url.pathname.endsWith("/create")) {
      const task = await request.json();
      if (await this.state.storage.get("task")) return Response.json({ error: "task_already_exists" }, { status: 409 });
      if (!task?.taskId || !task?.userId || !task?.repo) {
        return Response.json({ error: "invalid_task_identity" }, { status: 400 });
      }
      const stored = {
        ...task,
        ...(Array.isArray(task.messages) ? { messages: assignMessageSeq(task.messages) } : {}),
        ref: task.ref || task.executionContext?.ref || "main",
        parentTaskId: task.parentTaskId ?? task.executionContext?.parent_task_id ?? null,
        correlationId: task.correlationId || deriveCorrelationId({ taskId: task.taskId, parentContext: task.executionContext }),
      };
      await this.state.storage.put("task", stored);
      await syncChatAlarm(this.state.storage, stored);
      return Response.json(stored, { status: 201 });
    }
    if (url.pathname.endsWith("/upsert")) {
      const task = await request.json();
      const stored = { ...task, ...(Array.isArray(task?.messages) ? { messages: assignMessageSeq(task.messages) } : {}) };
      await this.state.storage.put("task", stored);
      await syncChatAlarm(this.state.storage, stored);
      return Response.json(stored, { status: 200 });
    }
    if (url.pathname.endsWith("/delete")) {
      const body = await request.json().catch(() => ({}));
      const current = await this.state.storage.get("task");
      if (!current || current.taskId !== body?.taskId) return Response.json({ error: "task_not_found" }, { status: 404 });
      await this.state.storage.deleteAlarm?.();
      await clearEvents(this.state.storage);
      await this.state.storage.delete("task");
      return Response.json({ deleted: true, taskId: body.taskId });
    }
    if (url.pathname.endsWith("/chat/schedule") || url.pathname.endsWith("/start")) {
      const body = await request.json().catch(() => ({}));
      const delayMs = Math.min(60000, Math.max(0, Number(body?.delayMs) || 0));
      await scheduleTaskAlarm(this.state.storage, url.pathname.endsWith("/chat/schedule") ? "chat" : "task-start", Date.now() + 1 + delayMs);
      return Response.json({ scheduled: true, delayMs }, { status: 202 });
    }
    if (url.pathname.endsWith("/ci/schedule") || url.pathname.endsWith("/deploy/schedule")) {
      const body = await request.json().catch(() => ({}));
      const delayMs = Math.min(60000, Math.max(500, Number(body?.delayMs) || 12000));
      const lane = url.pathname.endsWith("/ci/schedule") ? "ci" : "deploy";
      await scheduleTaskAlarm(this.state.storage, lane, Date.now() + delayMs);
      return Response.json({ scheduled: true, delayMs }, { status: 202 });
    }
    if (url.pathname.endsWith("/update")) {
      const update = await request.json(), current = await this.state.storage.get("task");
      if (!current || current.taskId !== update.taskId) return Response.json({ error: "task_not_found" }, { status: 404 });
      if (current.version !== update.expectedVersion) return Response.json({ error: "version_conflict" }, { status: 409 });
      const allowChatTurnReset = (current.threadType === "chat" || String(current.taskId || "").startsWith("chat-")) && update.status === "CHAT" && update.patch?.turnReset === true && Boolean(update.patch?.lastTurnId) && update.patch.lastTurnId !== current.cancelledTurnId;
      if (current.status === "CANCELLED" && update.status !== "CANCELLED" && !allowChatTurnReset) return Response.json({ error: "task_cancelled" }, { status: 409 });
      const immutableCheck = assertImmutableTaskPatch(current, update.patch || {});
      if (!immutableCheck.ok) return Response.json({ error: "immutable_context_field", field: immutableCheck.field, reason: immutableCheck.reason }, { status: 409 });
      if (update.status && update.status !== current.status && !allowChatTurnReset) assertTransition(current.status, update.status);
      const chatTurnError = Object.hasOwn(update.patch || {}, "chatTurn") ? chatTurnPatchError(current, update.patch.chatTurn) : null;
      if (chatTurnError) return Response.json({ error: chatTurnError }, { status: 409 });
      const nowIso = new Date().toISOString();
      const patch = { ...(update.patch || {}) };
      if (Array.isArray(patch.messages)) patch.messages = assignMessageSeq(patch.messages);
      const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([k]) => k !== "turnReset")), status: update.status ?? current.status, version: current.version + 1, updatedAt: nowIso };
      if (next.status !== current.status) next.statusChangedAt = nowIso;
      if (next.status === "AWAITING_APPROVAL" && !next.approvalExpiresAt) {
        const { computeApprovalExpiresAt } = await import("../orchestrator/approval-expiry.mjs");
        next.approvalExpiresAt = computeApprovalExpiresAt(Date.parse(nowIso));
      }
      await this.state.storage.put("task", next);
      if (next.status !== "AWAITING_APPROVAL") await clearTaskAlarm(this.state.storage, "approval-expiry");
      if (next.ci?.status !== "pending") await clearTaskAlarm(this.state.storage, "ci");
      if (next.deployStatus !== "pending") await clearTaskAlarm(this.state.storage, "deploy");
      if (next.status === "CANCELLED") {
        const activeExec = await this.state.storage.get("workspaceExec");
        if (activeExec?.status === "pending") await finalizeWorkspaceExec({ storage: this.state.storage, state: activeExec, status: "cancelled", error: "task_cancelled" });
        await clearAllTaskAlarms(this.state.storage);
      } else if (next.status === "AWAITING_APPROVAL") {
        const { scheduleApprovalExpiryAlarm } = await import("../orchestrator/approval-expiry.mjs");
        await scheduleApprovalExpiryAlarm(this.state, next, Date.parse(nowIso));
      }
      if (next.status !== "CANCELLED") await syncChatAlarm(this.state.storage, next);
      const changeEvents = taskChangeEvents(current, next);
      if (changeEvents.length) {
        try {
          await this.publish(changeEvents);
        } catch (err) {
          console.error("task_update_event_persist_failed", next.taskId, err instanceof Error ? err.message : String(err));
          if (!next.streamWarning) {
            next.streamWarning = "事件日志持久化失败，已保留任务快照状态。";
            await this.state.storage.put("task", next);
          }
        }
      }
      return Response.json(next);
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  async alarm() {
    const branchLease = await this.state.storage.get("branchOwnerLease");
    if (branchLease && branchLease.expiresAt <= Date.now()) {
      await this.state.storage.delete("branchOwnerLease");
      await clearTaskAlarm(this.state.storage, "branch-lease");
    } else if (branchLease) {
      const schedule = await this.state.storage.get("alarmSchedule") || {};
      if (!Number.isFinite(schedule["branch-lease"])) await scheduleTaskAlarm(this.state.storage, "branch-lease", branchLease.expiresAt);
    }
    let task = await this.state.storage.get("task");
    if (!task) return;
    if (task.status === "CANCELLED") {
      const exec = await this.state.storage.get("workspaceExec");
      if (exec?.status === "pending") await finalizeWorkspaceExec({ storage: this.state.storage, state: exec, status: "cancelled", error: "task_cancelled" });
      await clearAllTaskAlarms(this.state.storage);
      return;
    }
    let due = await takeDueTaskAlarm(this.state.storage);
    if (!due) {
      const now = Date.now(), exec = await this.state.storage.get("workspaceExec");
      const schedule = await this.state.storage.get("alarmSchedule") || {};
      if (exec?.status === "pending" && !Number.isFinite(schedule.workspace)) await scheduleTaskAlarm(this.state.storage, "workspace", now + 1);
      if (task.deployStatus === "pending" && !Number.isFinite(schedule.deploy)) await scheduleTaskAlarm(this.state.storage, "deploy", now + 1);
      if (task.status === "AWAITING_APPROVAL" && task.ci?.status === "pending" && !Number.isFinite(schedule.ci)) await scheduleTaskAlarm(this.state.storage, "ci", now + 1);
      if (task.status === "AWAITING_APPROVAL" && !Number.isFinite(schedule["approval-expiry"])) await scheduleTaskAlarm(this.state.storage, "approval-expiry", Math.max(now + 1, Date.parse(task.approvalExpiresAt || "") || now + 1));
      if (!ALARM_SKIP_STATUSES.has(task.status) && exec?.status !== "pending" && !Number.isFinite(schedule["task-start"])) await scheduleTaskAlarm(this.state.storage, "task-start", now + 1);
      if (isChatTurnActive(task.chatTurn?.state) && !chatLeaseFresh(task) && !Number.isFinite(schedule.chat)) await scheduleTaskAlarm(this.state.storage, "chat", now + 1);
      due = await takeDueTaskAlarm(this.state.storage, now + 2);
    }
    if (!due) return;
    if (due.lane === "branch-lease") {
      const lease = await this.state.storage.get("branchOwnerLease");
      if (lease && lease.expiresAt <= Date.now()) await this.state.storage.delete("branchOwnerLease");
      else if (lease) await scheduleTaskAlarm(this.state.storage, "branch-lease", lease.expiresAt);
      return;
    }
    if (due.lane === "workspace") {
      const exec = await this.state.storage.get("workspaceExec");
      if (exec?.status === "pending") {
        const { advanceWorkspaceExecAlarm } = await import("../workspace/runner-alarm.mjs");
        await advanceWorkspaceExecAlarm({ env: this.env, task, storage: this.state.storage, setAlarm: (when) => scheduleTaskAlarm(this.state.storage, "workspace", when) });
        if ((await this.state.storage.get("workspaceExec"))?.status !== "pending") await clearTaskAlarm(this.state.storage, "workspace");
      } else await clearTaskAlarm(this.state.storage, "workspace");
      return;
    }
    if (due.lane === "deploy") {
      task = await this.state.storage.get("task") || task;
      if (task.deployStatus === "pending") {
        const { syncPendingDeployment, scheduleDeployFollowUpAlarm } = await import("../orchestrator/deploy.mjs");
        const updated = await syncPendingDeployment(this.env, task);
        await scheduleDeployFollowUpAlarm(this.state, updated || task);
      } else await clearTaskAlarm(this.state.storage, "deploy");
      return;
    }
    if (due.lane === "ci") {
      task = await this.state.storage.get("task") || task;
      if (task.status === "AWAITING_APPROVAL" && task.ci?.status === "pending") {
        const { syncPendingDocsCi, scheduleCiFollowUpAlarm } = await import("../orchestrator/async-ci.mjs");
        const updated = await syncPendingDocsCi(this.env, task, { task });
        const active = updated || task;
        if (active.status === "AWAITING_APPROVAL" && active.ci?.status === "pending") await scheduleCiFollowUpAlarm(this.state, active);
        else if (active.status === "AWAITING_APPROVAL") {
          const { scheduleApprovalExpiryAlarm } = await import("../orchestrator/approval-expiry.mjs");
          await scheduleApprovalExpiryAlarm(this.state, active);
        }
      } else await clearTaskAlarm(this.state.storage, "ci");
      return;
    }
    if (due.lane === "approval-expiry") {
      task = await this.state.storage.get("task") || task;
      if (task.status === "AWAITING_APPROVAL") {
        const { expireTaskIfNeeded, scheduleApprovalExpiryAlarm } = await import("../orchestrator/approval-expiry.mjs");
        const result = await expireTaskIfNeeded(this.env, task, {
          persistDirect: async (status, patch) => {
            const nowIso = new Date().toISOString();
            const current = await this.state.storage.get("task") || task;
            const updated = { ...current, ...patch, status, statusChangedAt: nowIso, version: (current.version || 0) + 1, updatedAt: nowIso };
            await this.state.storage.put("task", updated);
            await this.publish(taskChangeEvents(current, updated));
            return updated;
          },
        });
        if (!result.expired) await scheduleApprovalExpiryAlarm(this.state, result.task || task);
      } else await clearTaskAlarm(this.state.storage, "approval-expiry");
      return;
    }
    if (due.lane === "chat") {
      task = await this.state.storage.get("task") || task;
      if (!isChatTurnActive(task.chatTurn?.state)) { await clearTaskAlarm(this.state.storage, "chat"); return; }
      if (chatLeaseFresh(task)) { await scheduleTaskAlarm(this.state.storage, "chat", Number(task.chatTurn.leaseUntil) + 1); return; }
      if (Number(task.chatTurn.retryAt) > Date.now()) { await scheduleTaskAlarm(this.state.storage, "chat", Number(task.chatTurn.retryAt)); return; }
      const { advanceChatTurn } = await import("../orchestrator/chat-loop-runner.mjs");
      const step = await advanceChatTurn(this.env, task);
      if (Number(step?.rescheduleAt) > Date.now()) { await scheduleTaskAlarm(this.state.storage, "chat", step.rescheduleAt); return; }
      const after = await this.state.storage.get("task");
      if (isChatTurnActive(after?.chatTurn?.state)) await scheduleTaskAlarm(this.state.storage, "chat", chatLeaseFresh(after) ? Number(after.chatTurn.leaseUntil) + 1 : Date.now() + 1);
      else await clearTaskAlarm(this.state.storage, "chat");
      return;
    }
    if (due.lane === "task-start" && !ALARM_SKIP_STATUSES.has(task.status)) {
      const { executeCodeTask } = await import("../orchestrator/runner.mjs");
      const { getProvider } = await import("../providers/index.mjs");
      await executeCodeTask(this.env, task, getProvider(this.env, {
        preferredProvider: task.preferredProvider || undefined,
        preferredModel: task.preferredModel || undefined,
        providerOrder: Array.isArray(task.providerOrder) ? task.providerOrder : undefined,
        taskMode: true,
        rotateKeysOn429: typeof task.rotateKeysOn429 === "boolean" ? task.rotateKeysOn429 : true,
      }));
    }
  }
}
