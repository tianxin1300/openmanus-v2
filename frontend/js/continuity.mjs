export function mergeConversationMessages(rootMessages, taskMessages) {
  const merged = new Map();
  for (const message of [...(Array.isArray(rootMessages) ? rootMessages : []), ...(Array.isArray(taskMessages) ? taskMessages : [])]) {
    if (!message || typeof message.content !== "string") continue;
    merged.set([message.role, message.content, message.at || ""].join("\\u0000"), message);
  }
  return [...merged.values()].sort((a, b) => (Date.parse(a.at || "") || 0) - (Date.parse(b.at || "") || 0));
}
