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
import { buildChatTurn, enqueueChatTurn, advanceChatTurn, chatTurnDecisionPatch, afterApprovalDecision } from "./chat-loop-runner.mjs";
import { createTaskRecord, getTaskRecord, updateTaskRecord, taskRecordStub } from "../workflow/task-store.mjs";

const LEGS = {
  enqueue: "real", step: "real", card: "real",
  approval: "equivalence_same_decision_patch",
  execution: "real_execute_confirmed_command_segment",
  persist: "real_verify_branch_head_segment",
};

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

export async function finishPersistentLoopCheck(state, { env, user, repo, execution, reply }) {
  const detail = {
    legs: state.legs, turnId: state.turnId, enqueuedState: state.enqueuedState || null,
    stepOutcome: state.stepOutcome || null, cardBranch: state.cardBranch,
    cardEventArrived: state.cardEventArrived || false, cardEventBranch: state.cardEventBranch || null,
    ...(state.error ? { error: state.error } : {}),
  };
  if (!state.ok || !state.record) return { ok: false, ...detail };
  try {
    const task = state.record;
    const patch = {
      pendingAction: null,
      ...chatTurnDecisionPatch(task, {
        decision: "approved", reply: reply || "self-check approved",
        ok: execution?.ok === true,
        toolCallIds: task.pendingAction?.knownParams?.toolCallIds || [],
        branch: execution?.branch || state.cardBranch,
        afterSha: execution?.after_sha || null,
        changedPaths: execution?.changed_paths || [],
        result: {
          ok: execution?.ok === true, decision: "approved",
          branch: execution?.branch || state.cardBranch,
          after_sha: execution?.after_sha || null,
          changed_paths: execution?.changed_paths || [],
          message: reply || "",
        },
      }),
      updatedAt: new Date().toISOString(),
    };
    const saved = await updateTaskRecord(env, task, null, patch);
    const fields = await afterApprovalDecision(env, saved, { reply: reply || "", kind: "chat" });
    const eventsBody = await (await taskRecordStub(env, user.userId, repo, task.taskId)
      .fetch("https://task.internal/events?after=0")).json().catch(() => ({}));
    const events = Array.isArray(eventsBody?.events) ? eventsBody.events : [];
    const kinds = {};
    for (const event of events) kinds[event.type] = event.kind || null;
    const finished = events.filter((e) => e.type === "chat.turn.finished").at(-1);
    const ok = Boolean(saved.chatTurn?.state === "done" && fields.chatTurnState === "done"
      && finished?.kind === "system" && finished?.data?.state === "done"
      && kinds["assistant.delta"] === "model"
      && kinds["tool.approval.requested"] === "action"
      && execution?.ok === true && execution?.after_sha);
    return {
      ok, ...detail, finalState: saved.chatTurn?.state || null,
      eventKinds: kinds, afterSha: execution?.after_sha || null,
      ...(ok ? {} : { error: "persistent_loop_finish_mismatch" }),
    };
  } catch (error) {
    return { ok: false, ...detail, error: String(error?.message || error).slice(0, 200) };
  }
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

// source_sha alignment 2026-12-28 long-task-enqueue-race-3
