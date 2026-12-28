// Test adapter for the persistent chat loop: task-intent handleChat /
// running-message calls now return 202 queued_task and the DO chat
// alarm advances the turn. Tests that asserted the synchronous result
// settle the queued turn by driving advanceChatTurn (the same step
// the alarm runs) until a terminal/awaiting outcome, then assert on
// the synthesized final response exactly as before.
import { advanceChatTurn } from "../../src/orchestrator/chat-loop-runner.mjs";

export async function settleQueuedChat(env, response, { maxSteps = 12 } = {}) {
  if (!response || response.status !== 202) return response;
  const body = await response.clone().json().catch(() => ({}));
  if (body.kind !== "queued_task" || !body.task) return response;
  let task = body.task;
  let result = null;
  for (let step = 0; step < maxSteps; step += 1) {
    result = await advanceChatTurn(env, task);
    task = result.task || task;
    if (result.outcome !== "suspended") break;
  }
  const finalBody = {
    ...body, ...result, kind: result.kind, reply: result.reply || "",
    ...((result.approvalCard || body.approvalCard) ? { approvalCard: result.approvalCard || body.approvalCard } : {}), pendingAction: result.pendingAction || null,
    modelUsed: result.modelUsed || null, task, threadId: body.threadId || task.taskId,
    hasToolCalls: Boolean(result.toolCalls?.length), toolCalls: result.toolCalls || [],
    generatedFiles: result.generatedFiles || [], cancelled: result.outcome === "cancelled" || undefined, state: task.chatTurn?.state || null,
  };
  delete finalBody.chatTurn;
  if (!finalBody.approvalCard) delete finalBody.approvalCard;
  return Response.json(finalBody, { status: result.httpStatus || 200 });
}
