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
    state.ok = Boolean(state.enqueuedState === "queued"
      && current?.chatTurn?.state === "awaiting_approval"
      && state.cardBranch === branch && state.cardPath === path
      && current?.pendingAction?.approvalCard);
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
