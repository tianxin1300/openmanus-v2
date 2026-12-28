// One client message id (turnId) owns exactly one user message and one
// assistant message in a persisted thread. Every append path upserts by
// turnId+role instead of pushing, so replays, approval decisions and
// cancellation fallbacks can never duplicate a turn.
export function upsertTurnMessage(messages, entry, { force = false } = {}) {
  const list = Array.isArray(messages) ? [...messages] : [];
  if (!entry?.turnId || !entry?.role) return [...list, entry];
  const index = list.findIndex((item) => item?.turnId === entry.turnId && item?.role === entry.role);
  if (index === -1) return [...list, entry];
  const existing = list[index];
  // A synced assistant reply is final: a replay keeps the stored copy.
  if (!force && entry.role === "assistant" && existing.deliveryState === "synced" && entry.deliveryState === "synced" && existing.content === entry.content) return list;
  list[index] = { ...existing, ...entry, at: existing.at || entry.at };
  return list;
}

export function storedTurnReply(record, turnId) {
  if (!record || !turnId) return null;
  const messages = Array.isArray(record.messages) ? record.messages : [];
  const assistant = messages.find((item) => item?.turnId === turnId && item?.role === "assistant" && typeof item.content === "string" && item.content);
  if (!assistant) return null;
  // Awaiting approval is not a reply: the card lives in pendingAction
  // + events, never as an assistant body.
  const complete = record.chatTurn?.turnId === turnId
    ? ["done", "failed", "cancelled"].includes(record.chatTurn.state)
    : assistant.deliveryState === "synced";
  return complete ? assistant : null;
}
