// source_sha alignment 2026-12-28 deterministic-report-approval-1430
// Persistent-loop self-check segment (segment 3, invariant 6):
// enqueue -> alarm step -> approval card -> approval decision ->
// persisted finish, on a throwaway TaskRecord with the explicit
// template trigger (zero model calls). Legs are labelled truthfully:
// enqueue/step/card/decision-patch/finished-event run the real
// production functions against the real DO store; the approved
// execution itself is the execute_confirmed_command segment's real
// Runner result for the same branch/file (not re-run here), and
// branch-head verification is that segment's verify leg. The model
// path stays covered by old_conversation_model_write_batch.
import { buildChatTurn, enqueueChatTurn, advanceChatTurn, afterApprovalDecision, chatTurnDecisionPatch } from "./chat-loop-runner.mjs";
import { approvalEventData, emitApprovalResolved, queueApprovedExecutionPatch } from "./approval-execution.mjs";
import { emitThreadEvents } from "./tool-loop-helpers.mjs";
import { verifyApprovalBinding } from "./approval-binding.mjs";
import { rejectionReply } from "./write-report.mjs";
import { upsertTurnMessage } from "./turn-messages.mjs";
import { createTaskRecord, getTaskRecord, updateTaskRecord, taskRecordStub } from "../workflow/task-store.mjs";

const LEGS = {
  enqueue: "real", step: "real", card: "real",
  approval: "equivalence_same_queue_patch_service_user_cannot_pass_human_github_auth",
  execution: "real_alarm_lane_same_execute_confirmed_command",
  persist: "real_record_and_event_log",
};
export const BANNED_BODY_TERMS = ["git status", "git commit", "回读", "折叠摘要", "同批命令", "条命令", "SHA-256", "workspace_exec", "patch_blob_sha", "head SHA"];
export const bannedTermsIn = (text) => BANNED_BODY_TERMS.filter((term) => String(text || "").includes(term));

export async function startPersistentLoopCheck({ env, user, repo, trigger, branch, path, callTool }) {
  const state = { ok: false, legs: LEGS, record: null, turnId: null, cardBranch: null, error: null };
  if (!env?.TASKS) { state.error = "task_store_unavailable"; return state; }
  try {
    const taskId = "chat-" + crypto.randomUUID();
    const now = new Date().toISOString();
    const record = await createTaskRecord(env, {
      taskId, userId: user.userId, repo, branch, ref: branch, threadType: "chat",
      status: "CHAT", version: 1, instruction: "persistent-loop self-check",
      messages: [], attachments: [], steps: [], diff: [], selfCheck: true,
      createdAt: now, updatedAt: now,
    });
    const chatTurn = buildChatTurn({
      turnId: crypto.randomUUID(), mode: "task", user,
      message: trigger, explicitMessage: trigger, env, boundBranch: branch,
    });
    state.turnId = chatTurn.turnId;
    // Subscriber-end assertion (12:56): live-subscribe BEFORE enqueue
    // like the frontend waiter; the approval card must ARRIVE on the
    // subscription, not merely exist in the record.
    const subEvents = [];
    let subReader = null;
    try {
      const res = await taskRecordStub(env, user.userId, repo, taskId).fetch("https://task.internal/events?after=0&stream=1&live=1");
      subReader = res.body?.getReader?.() || null;
      if (subReader) (async () => { const dec = new TextDecoder(); let buf = ""; try { for (;;) { const { done, value } = await subReader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const frame = buf.slice(0, i); buf = buf.slice(i + 2); const dl = frame.split("\n").find((l) => l.startsWith("data: ")); if (dl) { try { subEvents.push(JSON.parse(dl.slice(6))); } catch {} } } } } catch {} })();
    } catch {}
    state.subEvents = subEvents; state.subReader = subReader;
    const saved = await enqueueChatTurn({
      env, existing: record, chatTurn,
      deps: { provider: null, callTool },
    });
    state.enqueuedState = saved.chatTurn?.state || null;
    // One alarm step; if the real alarm wins the lease race, poll the
    // record until it parks on the card (either way the step is real).
    let stepped = await advanceChatTurn(env, saved, { callTool });
    let current = stepped.task || await getTaskRecord(env, user.userId, repo, taskId);
    for (let i = 0; i < 40 && !["awaiting_approval", "done", "failed", "cancelled"].includes(current?.chatTurn?.state); i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      current = await getTaskRecord(env, user.userId, repo, taskId).catch(() => current);
      if (current?.chatTurn?.state === "queued" || current?.chatTurn?.state === "planning") {
        stepped = await advanceChatTurn(env, current, { callTool }).catch(() => stepped);
        current = stepped.task || current;
      }
    }
    state.record = current;
    state.stepOutcome = stepped.outcome || null;
    state.cardBranch = current?.pendingAction?.knownParams?.branch || null;
    state.cardPath = current?.pendingAction?.knownParams?.fileWrites?.[0]?.path || null;
    await new Promise((r) => setTimeout(r, 500));
    try { await state.subReader?.cancel?.(); } catch {}
    const cardEvent = (state.subEvents || []).find((e) => e.type === "tool.approval.requested" && e.data?.approvalCard?.status === "pending");
    state.cardEventArrived = Boolean(cardEvent);
    state.cardEventBranch = cardEvent?.data?.approvalCard?.branch || null;
    state.ok = Boolean(state.enqueuedState === "queued"
      && current?.chatTurn?.state === "awaiting_approval"
      && state.cardBranch === branch && state.cardPath === path
      && current?.pendingAction?.approvalCard
      && state.cardEventArrived && state.cardEventBranch === branch);
    if (!state.ok) state.error = "persistent_loop_no_card:" + (current?.chatTurn?.state || "unknown");
  } catch (error) {
    state.error = String(error?.message || error).slice(0, 200);
  }
  return state;
}

export async function finishPersistentLoopCheck(state, { env, user, repo, deps = {} }) {
  const detail = {
    legs: state.legs, turnId: state.turnId, enqueuedState: state.enqueuedState || null,
    stepOutcome: state.stepOutcome || null, cardBranch: state.cardBranch,
    cardEventArrived: state.cardEventArrived || false, cardEventBranch: state.cardEventBranch || null,
    ...(state.error ? { error: state.error } : {}),
  };
  if (!state.ok || !state.record) return { ok: false, ...detail };
  try {
    const task = state.record;
    const card = task.pendingAction?.approvalCard || null;
    const actionId = task.pendingAction?.actionId;
    const beforeBody = await (await taskRecordStub(env, user.userId, repo, task.taskId)
      .fetch("https://task.internal/events?after=0")).json().catch(() => ({}));
    const watermark = (beforeBody?.events || []).at(-1)?.seq || 0;
    // Same queue patch + approved event + alarm schedule the HTTP
    // decision entry runs after auth/binding (auth leg is equivalence:
    // a service user cannot pass human GitHub App auth). Ack must
    // return queued/executing before the batch executes.
    const kp = task.pendingAction?.knownParams || {};
    const bindingCheck = await verifyApprovalBinding(kp.approvalBinding || card?.approvalBinding, {
      commands: (kp.commands || []).map(String), fileWrites: kp.fileWrites || [], patchBlobSha: kp.patchBlobSha || "",
    });
    const ackStartedMs = Date.now();
    const queuePatch = queueApprovedExecutionPatch(task, { pendingAction: task.pendingAction, user });
    const messages = (task.messages || []).filter((m) => !(m?.role === "assistant" && m.turnId === state.turnId && card?.summary && m.content === card.summary));
    const saved = await updateTaskRecord(env, task, null, { ...queuePatch, messages });
    const callIds = kp.toolCallIds?.length ? kp.toolCallIds : [kp.toolCallId].filter(Boolean);
    await emitThreadEvents(env, saved, (callIds.length ? callIds : [null]).map((callId) => ({
      type: "tool.approval.approved", data: approvalEventData(saved, task.pendingAction, { toolCallId: callId }),
    }))).catch(() => {});
    const decisionFields = await afterApprovalDecision(env, saved, { reply: "", kind: "chat", deps });
    const ackMs = Date.now() - ackStartedMs;
    const ack = { chatTurnState: decisionFields.chatTurnState, task: saved };
    const atAck = await getTaskRecord(env, user.userId, repo, task.taskId).catch(() => null);
    const ackEvents = (await (await taskRecordStub(env, user.userId, repo, task.taskId)
      .fetch("https://task.internal/events?after=" + watermark)).json().catch(() => ({})))?.events || [];
    const ackBeforeExecution = Boolean(bindingCheck.ok && ack.chatTurnState === "executing"
      && atAck?.pendingAction === null && atAck?.chatTurn?.approvedExecution
      && !ackEvents.some((e) => e.type === "tool.call.finished"));
    // Drive the chat alarm lane (the real alarm may win steps; either
    // way the same advanceChatTurn step executes the queued batch).
    let current = atAck || ack.task || task;
    for (let i = 0; i < 160 && !["done", "failed", "cancelled", "awaiting_approval"].includes(current?.chatTurn?.state); i += 1) {
      const stepped = await advanceChatTurn(env, current, deps).catch(() => null);
      current = stepped?.task || await getTaskRecord(env, user.userId, repo, task.taskId).catch(() => current);
      if (["leased", "retry_wait", "waiting_sync"].includes(stepped?.outcome)) {
        await new Promise((r) => setTimeout(r, 1500));
        current = await getTaskRecord(env, user.userId, repo, task.taskId).catch(() => current);
      }
    }
    const eventsBody = await (await taskRecordStub(env, user.userId, repo, task.taskId)
      .fetch("https://task.internal/events?after=0")).json().catch(() => ({}));
    const events = Array.isArray(eventsBody?.events) ? eventsBody.events : [];
    const kinds = {};
    for (const event of events) kinds[event.type] = event.kind || null;
    const idx = (type, pred = () => true) => events.findIndex((e) => e.seq > watermark && e.type === type && pred(e));
    const order = {
      approved: idx("tool.approval.approved"), started: idx("tool.call.started"),
      finished: idx("tool.call.finished"), resolved: idx("tool.approval.resolved"),
      turnFinished: idx("chat.turn.finished", (e) => e.data?.state === "done"),
    };
    const eventOrderOk = order.approved >= 0 && order.approved < order.started
      && order.started < order.finished && order.finished < order.resolved && order.resolved < order.turnFinished;
    const at = (i) => Date.parse(events[i]?.at || "") || null;
    const finishedEvent = events[order.turnFinished] || null;
    const body = String(current?.chatTurn?.reply || "");
    const storedBody = (current?.messages || []).filter((m) => m.role === "assistant" && m.turnId === state.turnId).at(-1)?.content || "";
    // Live vs replay through the exact frontend reducer/formatter.
    const { createTaskState, reduceTaskEvent, formatWorkSummaryText } = await import("../../frontend/js/task-panel.mjs");
    const { resolvedApprovalLinesFromEvents } = await import("../../frontend/js/approval-card.mjs");
    const { freezeTurnState } = await import("../../frontend/js/history-hydrate.mjs");
    const liveState = createTaskState({ taskId: task.taskId, repo, turnId: state.turnId });
    for (const e of events) reduceTaskEvent(liveState, e);
    const replayState = createTaskState({ taskId: task.taskId, repo, turnId: state.turnId });
    for (const e of events) reduceTaskEvent(replayState, e);
    freezeTurnState(replayState, replayState.turnFinishedAt);
    const liveLabel = formatWorkSummaryText(liveState).label;
    const replayLabel = formatWorkSummaryText(replayState).label;
    const resolvedLine = resolvedApprovalLinesFromEvents(events).at(-1)?.text || "";
    const noZombie = Boolean(!liveState.stage && !liveState.steps.some((st) => st.status === "in_progress") && liveState.finishedAt);
    const pendingCopyAbsent = !body.includes("这一步还没真正执行") && !body.includes("你确认后我再继续");
    const banned = [...bannedTermsIn(body), ...bannedTermsIn(card?.summary), ...bannedTermsIn(resolvedLine)];
    const timing = current?.chatTurn?.timing || {};
    const ok = Boolean(current?.chatTurn?.state === "done" && ackBeforeExecution && eventOrderOk
      && finishedEvent?.kind === "system" && kinds["tool.approval.requested"] === "action"
      && liveLabel === replayLabel && body && body === storedBody && noZombie
      && pendingCopyAbsent && banned.length === 0
      && Number.isFinite(finishedEvent?.data?.serverWorkDurationMs)
      && finishedEvent.data.serverWorkDurationMs === timing.workDurationMs);
    return {
      ok, ...detail, finalState: current?.chatTurn?.state || null,
      eventKinds: kinds, eventOrder: order, eventOrderOk,
      ackMs, ackBeforeExecution, bindingOk: bindingCheck.ok,
      approvalToStartedMs: at(order.started) && at(order.approved) ? at(order.started) - at(order.approved) : null,
      approvalToFinishedMs: at(order.turnFinished) && at(order.approved) ? at(order.turnFinished) - at(order.approved) : null,
      terminalEventArrived: Boolean(finishedEvent), terminalSeq: finishedEvent?.seq || null,
      terminalTurnId: finishedEvent?.data?.turnId || null, subscriberWatermark: watermark,
      timing, serverWorkDurationMs: finishedEvent?.data?.serverWorkDurationMs ?? null,
      execution: { after_sha: events[order.finished]?.data?.after_sha || null, changed_paths: events[order.finished]?.data?.changedPaths || [], verified: events[order.finished]?.data?.verified ?? null, patch_blob_sha: events[order.finished]?.data?.patch_blob_sha || null },
      liveLabel, replayLabel, liveReplayIdentical: liveLabel === replayLabel && body === storedBody,
      noZombie, pendingCopyAbsent, bannedTerms: banned,
      samples: {
        successReport: body,
        approvalCardSummary: card?.summary || "",
        approvalCardDetail: card?.detail || "",
        summaryLine: liveLabel,
        resolvedLine,
      },
      ...(ok ? {} : { error: "persistent_loop_finish_mismatch" }),
    };
  } catch (error) {
    return { ok: false, ...detail, error: String(error?.message || error).slice(0, 200) };
  }
}

// Real rejection path sample: a fresh card on a throwaway record,
// rejected through the real decision entry. No execution happens.
export async function runRejectionSampleCheck({ env, user, repo, trigger, branch, path, callTool, deps = {} }) {
  const started = await startPersistentLoopCheck({ env, user, repo, trigger, branch, path, callTool });
  if (!started.ok || !started.record) return { ok: false, source: "real_rejection_path_equivalence_auth_leg", error: started.error || "no_card" };
  const task = started.record;
  const pendingAction = task.pendingAction;
  const kp = pendingAction?.knownParams || {};
  const callIds = kp.toolCallIds?.length ? kp.toolCallIds : [kp.toolCallId || null];
  await emitThreadEvents(env, task, callIds.map((callId) => ({
    type: "tool.approval.rejected", data: approvalEventData(task, pendingAction, { toolCallId: callId }),
  }))).catch(() => {});
  const reply = rejectionReply();
  const now = new Date().toISOString();
  const saved = await updateTaskRecord(env, task, null, {
    messages: upsertTurnMessage(task.messages || [], { role: "assistant", content: reply, kind: "chat", turnId: started.turnId, deliveryState: "synced", at: now }),
    pendingAction: null,
    ...chatTurnDecisionPatch(task, { decision: "rejected", reply, pendingAction: null, ok: false, toolCallIds: callIds.filter(Boolean), branch: kp.branch || null }),
    updatedAt: now,
  });
  await emitApprovalResolved(env, saved, pendingAction, "rejected");
  await afterApprovalDecision(env, saved, { reply, kind: "chat", deps });
  return {
    ok: Boolean(reply && saved?.pendingAction === null && bannedTermsIn(reply).length === 0),
    source: "real_rejection_path_equivalence_auth_leg",
    samples: { failureReport: reply },
  };
}

// Long-task read segment (2026-12-28 11:33 retest failure): the exact
// user sentence shape — read every docs/*.md and summarize — driven
// through the real enqueue -> alarm-step -> multi-round tool loop with
// the real provider and real MCP tools, on a throwaway record. Legs:
// enqueue/step/model/tools real; HTTP entry + GitHub-App access leg is
// equivalence (service user cannot pass human GitHub App auth), the
// record is created the way ensureConversation now leaves it
// (messages only, no pre-written chatTurn).
export async function runLongTaskReadCheck({ env, user, repo, callTool, provider }) {
  const startedMs = Date.now();
  const message = "逐个读 docs 下的 md 文件并汇总每个文件讲了什么";
  const legs = { enqueue: "real", step: "real", model: "real", tools: "real", http_entry: "equivalence_service_user" };
  try {
    const taskId = "chat-" + crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const now = new Date().toISOString();
    const record = await createTaskRecord(env, {
      taskId, userId: user.userId, repo, ref: "main", threadType: "chat",
      status: "CHAT", version: 1, instruction: message.slice(0, 140),
      messages: [{ role: "user", content: message, at: now, turnId, deliveryState: "synced" }],
      attachments: [], steps: [], diff: [], selfCheck: true, lastTurnId: turnId,
      createdAt: now, updatedAt: now,
    });
    const chatTurn = buildChatTurn({ turnId, mode: "task", user, message, explicitMessage: message, env, boundBranch: "main" });
    // Visibility assertion (12:25): subscribe live BEFORE enqueue,
    // exactly like the frontend waiter, and record when each event
    // actually arrives. Done alone is not a pass: an intermediate
    // event must arrive before chat.turn.finished, first within 2s.
    const streamStartedMs = Date.now();
    const timeline = [];
    let streamReader = null;
    try {
      const streamRes = await taskRecordStub(env, user.userId, repo, taskId)
        .fetch("https://task.internal/events?after=0&stream=1&live=1");
      streamReader = streamRes.body?.getReader?.() || null;
      if (streamReader) {
        (async () => {
          const decoder = new TextDecoder();
          let buffer = "";
          try {
            for (;;) {
              const { done, value } = await streamReader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              let idx;
              while ((idx = buffer.indexOf("\n\n")) >= 0) {
                const frame = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
                const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
                if (!dataLine) continue;
                try {
                  const event = JSON.parse(dataLine.slice(6));
                  if (event?.type) timeline.push({ seq: event.seq ?? null, type: event.type, stage: event.data?.stage || null, tool: event.data?.tool || null, atMs: Date.now() - streamStartedMs });
                } catch {}
              }
            }
          } catch {}
        })();
      }
    } catch {}
    let current = await enqueueChatTurn({ env, existing: record, chatTurn, deps: { provider, callTool } });
    const enqueuedState = current.chatTurn?.state || null;
    let steps = 0;
    while (steps < 16 && !["done", "failed", "cancelled", "awaiting_approval"].includes(current?.chatTurn?.state)
      && Date.now() - startedMs < 270000) {
      const stepped = await advanceChatTurn(env, current, { provider, callTool }).catch((e) => ({ outcome: "threw:" + String(e?.message || e).slice(0, 120) }));
      if (stepped.outcome?.startsWith?.("threw:")) return { ok: false, legs, enqueuedState, steps, error: stepped.outcome, durationMs: Date.now() - startedMs };
      if (["leased", "retry_wait", "waiting_sync"].includes(stepped.outcome)) {
        // Real alarm step owns the lease; waiting is not a step.
        await new Promise((r) => setTimeout(r, 1500));
        current = await getTaskRecord(env, user.userId, repo, taskId).catch(() => current);
        continue;
      }
      steps += 1;
      current = stepped.task || await getTaskRecord(env, user.userId, repo, taskId).catch(() => current);
      if (stepped.outcome === "retry_scheduled") {
        await new Promise((r) => setTimeout(r, 1500));
        current = await getTaskRecord(env, user.userId, repo, taskId).catch(() => current);
      }
    }
    const turn = current?.chatTurn || {};
    const toolCalls = (turn.executedCalls || []).map((c) => c.tool);
    // Give the stream a beat to deliver the finished frame, then close.
    await new Promise((r) => setTimeout(r, 500));
    try { await streamReader?.cancel?.(); } catch {}
    const finishedIdx = timeline.findIndex((e) => e.type === "chat.turn.finished");
    const intermediate = timeline.filter((e, i) => e.type !== "chat.turn.finished" && (finishedIdx < 0 || i < finishedIdx));
    const firstIntermediateMs = intermediate.length ? intermediate[0].atMs : null;
    const visibilityOk = Boolean(intermediate.length >= 1 && firstIntermediateMs !== null && firstIntermediateMs <= 2000);
    // Replay assertion (12:53): after terminal, fetch through the
    // replay interface (stored events + record messages, what refresh
    // renders from) and require the assistant content to be identical
    // to the live reply — same source, same render path.
    const replayRecord = await getTaskRecord(env, user.userId, repo, taskId).catch(() => null);
    const replayMsg = (replayRecord?.messages || []).filter((m) => m.role === "assistant" && m.turnId === turnId).at(-1);
    const replayOk = Boolean(replayMsg && replayMsg.content === turn.reply);
    const ok = Boolean(enqueuedState === "queued" && turn.state === "done"
      && String(turn.reply || "").trim().length >= 40 && toolCalls.length >= 1 && visibilityOk && replayOk);
    return {
      ok, legs: { ...legs, visibility_stream: "real_live_subscription_before_enqueue" }, enqueuedState, steps, finalState: turn.state || null,
      rounds: turn.round ?? null, toolCalls, modelUsed: turn.modelUsed || null,
      replyExcerpt: String(turn.reply || "").slice(0, 300),
      durationMs: Date.now() - startedMs,
      visibility: { ok: visibilityOk, firstIntermediateMs, intermediateCount: intermediate.length, timeline: timeline.slice(0, 60) },
      replay: { ok: replayOk, identicalContent: replayOk },
      ...(ok ? {} : { error: turn.error || (!visibilityOk ? "visibility_no_intermediate_event_within_2s" : ("long_task_not_done:" + (turn.state || "unknown"))) }),
    };
  } catch (error) {
    return { ok: false, legs, error: String(error?.message || error).slice(0, 200), durationMs: Date.now() - startedMs };
  }
}

// source_sha alignment 2026-12-28 long-task-enqueue-race

// source_sha alignment 2026-12-28 branch-dependency-approval-terminal

// 13:13 retest chain, real production MCP: ensure branch (create +
// read-back) -> write file -> read back -> batch_patch -> branch head
// read-back -> delete branch -> absence read-back. This is the exact
// dependency order that broke (model-created branch != write branch).
export async function runBranchWriteChainCheck({ env, repo, suffix, callTool }) {
  const { ensureWriteBranch, taskBranchName } = await import("./branch-fallback.mjs");
  const branch = taskBranchName("chat-" + suffix + "chain");
  const path = "docs/self-check-chain-" + suffix + ".md";
  const task = { userId: "self-check", taskId: "chat-" + suffix + "chain", repo, branch, selfCheck: true };
  const scope = { task };
  const obj = (r) => {
    if (r?.structuredContent && typeof r.structuredContent === "object") return r.structuredContent;
    const text = r?.content?.find((i) => i?.type === "text")?.text;
    if (typeof text === "string") { try { return JSON.parse(text); } catch { return { text }; } }
    return r ?? null;
  };
  const legs = {};
  const evidence = {};
  try {
    const ensured = await ensureWriteBranch({ env, repo, branch, task, callTool });
    legs.ensure_branch_readback = Boolean(ensured.verified && /^[0-9a-f]{40}$/.test(ensured.headSha || ""));
    legs.ensure_audit_written = ensured.auditWritten === true;
    evidence.ensure = { branch, created: ensured.created, headSha: ensured.headSha, auditWritten: ensured.auditWritten };
    const created = obj(await callTool(env, "create_file", { repo, path, content: "chain " + suffix + "\n", branch, message: "self-check chain" }, scope));
    legs.write_file = Boolean(created?.commit?.sha || created?.id);
    evidence.writeCommitSha = created?.commit?.sha || null;
    const read1 = obj(await callTool(env, "get_file", { repo, path, branch }, scope));
    legs.write_readback = String(read1?.content || read1?.text || "").includes("chain " + suffix);
    evidence.readbackContent = String(read1?.content || read1?.text || "").slice(0, 120);
    const patched = obj(await callTool(env, "batch_patch", { repo, branch, patches: [{ path, search: "chain " + suffix, replace: "chain-done " + suffix }], message: "self-check chain patch" }, scope));
    legs.batch_patch = /^[0-9a-f]{40}$/.test(String(patched?.commit_sha || ""));
    const head = obj(await callTool(env, "get_branch", { repo, branch }, scope));
    legs.batch_patch_head_readback = head?.commit?.sha === patched?.commit_sha;
    const read2 = obj(await callTool(env, "get_file", { repo, path, branch }, scope));
    legs.batch_patch_content_readback = String(read2?.content || read2?.text || "").includes("chain-done " + suffix);
    evidence.patchCommitSha = patched?.commit_sha || null;
    evidence.branchHeadSha = head?.commit?.sha || null;
    evidence.patchedContent = String(read2?.content || read2?.text || "").slice(0, 120);
  } catch (error) {
    legs.error = String(error?.message || error).slice(0, 200);
  } finally {
    try {
      const deleted = obj(await callTool(env, "delete_branch", { repo, branch }, scope));
      legs.cleanup_delete_branch = deleted?.deleted === true || deleted?.verified_absent === true;
    } catch (error) { legs.cleanup_error = String(error?.message || error).slice(0, 160); }
  }
  const ok = ["ensure_branch_readback", "ensure_audit_written", "write_file", "write_readback", "batch_patch", "batch_patch_head_readback", "batch_patch_content_readback", "cleanup_delete_branch"].every((k) => legs[k] === true);
  return { ok, branch, path, legs, evidence };
}

// Card terminal / timer / waiting-message口径, asserted on the same
// pure functions the frontend renders with (no DOM needed).
export async function runApprovalTerminalCheck() {
  const { resolvedApprovalLinesFromEvents } = await import("../../frontend/js/approval-card.mjs");
  const { formatWorkSummaryText, isNoiseThoughtStep, formatTaskStepMeta } = await import("../../frontend/js/summary-format.mjs");
  const { createTaskState, reduceTaskEvent } = await import("../../frontend/js/task-panel.mjs");
  const { approvalPendingBlock, buildApprovalCard } = await import("./approval-card.mjs");
  const { classifyWorkspaceCommand } = await import("../workspace/command-policy.mjs");
  const { hasWriteBatchIntent } = await import("./explicit-exec-intent.mjs");
  const gitWriteBlocked = ["git checkout -b code/task-x", "git switch -c code/task-x", "git branch code/task-x", "git branch -d code/task-x"]
    .every((c) => classifyWorkspaceCommand(c).reason === "git_branch_write_blocked")
    && classifyWorkspaceCommand("git branch --show-current").readOnly === true;
  const singleFileCreateOneBatch = hasWriteBatchIntent("帮我创建一个文件 docs/a.md，内容 hi") === true
    && hasWriteBatchIntent("新建一个 docs/b.md") === true && hasWriteBatchIntent("读一下 docs/a.md") === false;
  const mutex = formatWorkSummaryText({ turnStartedAt: 1000000, steps: [{ status: "in_progress", title: "执行命令", startedAt: 1000000 }], chatTurnState: "executing", awaitingSinceMs: 1001000, timerPausedMs: 0 }, 1006000);
  const stateMutex = /^正在工作/.test(mutex.label) && !/等待批准/.test(mutex.label);
  const card = buildApprovalCard({ toolName: "create_file", args: { path: "docs/x.md" }, branch: "code/task-x", fileWrites: [{ path: "docs/x.md", content: "x" }] });
  const cardStatesBranchFirst = /批准后会怎样/.test(card.summary) && bannedTermsIn(card.summary).length === 0;
  const lines = resolvedApprovalLinesFromEvents([
    { seq: 1, type: "tool.approval.requested", data: { actionId: "pa-x", tool: "batch_patch" } },
    { seq: 2, type: "tool.approval.resolved", data: { actionId: "pa-x", decision: "approved", tool: "batch_patch", branch: "code/task-x", turnId: "t1", filePaths: ["docs/x.md"], action: "新建文件" } },
    { seq: 3, type: "tool.approval.resolved", data: { actionId: "pa-x", decision: "approved", tool: "batch_patch", branch: "code/task-x", turnId: "t1", filePaths: ["docs/x.md"], action: "新建文件" } },
  ]);
  const cardTerminalOneLine = lines.length === 1 && lines[0].text === "已批准 · 新建文件 docs/x.md";
  const t0 = 1_000_000;
  const waiting = formatWorkSummaryText({ turnStartedAt: t0, steps: [], chatTurnState: "awaiting_approval", awaitingSinceMs: t0 + 60_000, timerPausedMs: 0 }, t0 + 19 * 60_000);
  const timerExcludesWait = /等待批准 18分0秒 · 已工作 1分0秒/.test(waiting.label);
  const resumed = formatWorkSummaryText({ turnStartedAt: t0, steps: [], status: "RUNNING", timerPausedMs: 18 * 60_000 }, t0 + 19 * 60_000 + 30_000);
  const timerAfterResume = /正在工作 1分30秒/.test(resumed.label);
  const record = { pendingAction: { status: "pending", actionType: "mcp_write_approval", actionId: "pa-x" }, chatTurn: { state: "awaiting_approval", turnId: "t1" } };
  const waitingMessageBlocked = Boolean(approvalPendingBlock(record, "t2")) && !approvalPendingBlock(record, "t1");
  // Thought noise: plan stage / 0ms / empty thought mint no row;
  // a real thought (content + duration) still renders.
  const thoughtState = createTaskState({ taskId: "chat-x", repo: "", turnId: "t1" });
  const atIso = new Date().toISOString();
  reduceTaskEvent(thoughtState, { seq: 1, type: "turn.stage", kind: "plan", at: atIso, data: { stage: "model_generating", label: "模型生成中" } });
  reduceTaskEvent(thoughtState, { seq: 2, type: "thought", at: atIso, data: { text: "", durationMs: 0 } });
  reduceTaskEvent(thoughtState, { seq: 3, type: "thought", at: atIso, data: { text: "想清楚了", durationMs: 0 } });
  const noiseRows = thoughtState.steps.length;
  reduceTaskEvent(thoughtState, { seq: 4, type: "thought", at: atIso, data: { text: "想清楚了", durationMs: 1200 } });
  const thoughtNoiseFiltered = noiseRows === 0 && thoughtState.steps.length === 1
    && isNoiseThoughtStep({ kind: "thought", title: "", durationMs: 0 })
    && formatTaskStepMeta({ kind: "thought", durationMs: 0 }) === "";
  const zombieState = createTaskState({ taskId: "chat-x", repo: "", turnId: "t2" });
  reduceTaskEvent(zombieState, { seq: 1, type: "turn.stage", at: atIso, data: { stage: "model_generating", label: "模型生成中", timingStartedAtMs: t0, timingActiveMs: 1000 } });
  reduceTaskEvent(zombieState, { seq: 2, type: "chat.turn.finished", at: atIso, data: { state: "done", turnId: "t2", serverWorkDurationMs: 61000, timingActiveMs: 61000, timingAwaitingMs: 0, timingStartedAtMs: t0, timingFinishedAtMs: t0 + 61000 } });
  const zombieLabel = formatWorkSummaryText(zombieState, t0 + 999000).label;
  const noZombieRow = !zombieState.stage && /工作了1分1秒/.test(zombieLabel) && !/模型生成中/.test(zombieLabel);
  return { ok: cardTerminalOneLine && timerExcludesWait && timerAfterResume && waitingMessageBlocked && cardStatesBranchFirst && thoughtNoiseFiltered && gitWriteBlocked && singleFileCreateOneBatch && stateMutex && noZombieRow, noZombieRow, zombieLabel, gitWriteBlocked, singleFileCreateOneBatch, stateMutex, mutexLabel: mutex.label, cardTerminalOneLine, timerExcludesWait, timerAfterResume, waitingMessageBlocked, cardStatesBranchFirst, thoughtNoiseFiltered, thoughtSteps: thoughtState.steps.map((step) => ({ kind: step.kind, title: step.title, durationMs: step.durationMs })), cardSummary: card.summary, resolvedLine: lines[0]?.text || null, waitingLabel: waiting.label, resumedLabel: resumed.label };
}
