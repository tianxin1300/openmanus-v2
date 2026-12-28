export const TASK_STATE_VERSION = "v1";
export const TASK_STATES = Object.freeze([
  "CHAT",
  "RECEIVED",
  "CONTEXT_BOUND",
  "PLANNED",
  "AUTHORIZED",
  "ASSIGNED",
  "EXECUTING",
  "VERIFYING",
  "AWAITING_APPROVAL",
  "DELIVERED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
  "TIMED_OUT",
  "PARTIALLY_DELIVERED",
  "EXPIRED",
]);
export const TRANSITIONS = Object.freeze({
  CHAT: ["RECEIVED", "CONTEXT_BOUND", "CANCELLED"],
  RECEIVED: ["CONTEXT_BOUND", "BLOCKED", "CANCELLED", "TIMED_OUT"],
  CONTEXT_BOUND: ["PLANNED", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT"],
  PLANNED: ["AUTHORIZED", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT"],
  AUTHORIZED: ["ASSIGNED", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT"],
  ASSIGNED: ["EXECUTING", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT"],
  EXECUTING: ["VERIFYING", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT"],
  VERIFYING: ["AWAITING_APPROVAL", "DELIVERED", "PARTIALLY_DELIVERED", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT"],
  AWAITING_APPROVAL: ["DELIVERED", "PARTIALLY_DELIVERED", "CANCELLED", "TIMED_OUT", "EXPIRED"],
  DELIVERED: ["PARTIALLY_DELIVERED"],
  FAILED: [],
  BLOCKED: [],
  CANCELLED: [],
  TIMED_OUT: [],
  PARTIALLY_DELIVERED: ["DELIVERED"],
  EXPIRED: [],
});
export function canTransition(from, to) {
  return Object.hasOwn(TRANSITIONS, from) && TRANSITIONS[from].includes(to);
}
export function assertTransition(from, to) {
  if (!canTransition(from, to)) throw new Error("invalid_task_transition:" + from + "->" + to);
  return true;
}

// Chat-turn state machine (persistent task loop, segment 1). One chat
// turn's lifecycle lives in task.chatTurn.state — the single source of
// truth that replaces the old lastTurnStatus string. Active states are
// driven by the DO chat alarm lane; awaiting_approval parks until the
// approval decision; terminal states only reopen under a NEW turnId.
export const CHAT_TURN_STATES = Object.freeze([
  "queued", "planning", "model_turn", "tool_call", "awaiting_approval",
  "executing", "verifying", "done", "failed", "cancelled",
]);
export const CHAT_TURN_ACTIVE_STATES = Object.freeze([
  "queued", "planning", "model_turn", "tool_call", "executing", "verifying",
]);
export const CHAT_TURN_TERMINAL_STATES = Object.freeze(["done", "failed", "cancelled"]);
export const CHAT_TURN_TRANSITIONS = Object.freeze({
  queued: ["planning", "model_turn", "tool_call", "awaiting_approval", "executing", "verifying", "done", "failed", "cancelled"],
  planning: ["model_turn", "tool_call", "awaiting_approval", "executing", "verifying", "done", "failed", "cancelled"],
  model_turn: ["planning", "tool_call", "awaiting_approval", "executing", "verifying", "done", "failed", "cancelled"],
  tool_call: ["planning", "model_turn", "awaiting_approval", "executing", "verifying", "done", "failed", "cancelled"],
  awaiting_approval: ["planning", "executing", "verifying", "done", "failed", "cancelled"],
  executing: ["planning", "model_turn", "tool_call", "awaiting_approval", "verifying", "done", "failed", "cancelled"],
  verifying: ["planning", "model_turn", "tool_call", "awaiting_approval", "executing", "done", "failed", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
});
export function isChatTurnActive(state) {
  return CHAT_TURN_ACTIVE_STATES.includes(state);
}
export function isChatTurnTerminal(state) {
  return CHAT_TURN_TERMINAL_STATES.includes(state);
}
export function canChatTurnTransition(from, to) {
  return Object.hasOwn(CHAT_TURN_TRANSITIONS, from) && CHAT_TURN_TRANSITIONS[from].includes(to);
}
export function assertChatTurnTransition(from, to) {
  if (!canChatTurnTransition(from, to)) throw new Error("invalid_chat_turn_transition:" + from + "->" + to);
  return true;
}
