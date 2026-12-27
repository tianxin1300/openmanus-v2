const STORAGE_KEY = "openmanus_chats_v2";

function readAll() {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(value) ? value.filter((item) => item && typeof item.id === "string" && Array.isArray(item.msgs)) : [];
  } catch {
    return [];
  }
}

function writeAll(items) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(items)); return true; }
  catch { return false; }
}

function messageKey(message) {
  if (message?.turnId) return [message.turnId, message.role || ""].join("\u0000");
  return [message?.role || "", message?.content ?? message?.text ?? "", message?.at || ""].join("\u0000");
}

function normalizeMessage(message, syncState = "pending") {
  if (!message || typeof message !== "object" || typeof (message.content ?? message.text) !== "string") return null;
  return { ...message, content: message.content ?? message.text, at: message.at || new Date().toISOString(), syncState: message.syncState || syncState };
}

export function readConversationCache(id, repo = "") {
  if (!id) return null;
  return readAll().find((item) => item.id === id && (item.repo || "") === (repo || "")) || null;
}

export function cacheConversationMessage({ id, repo = "", message }) {
  if (!id) return false;
  const normalized = normalizeMessage(message);
  if (!normalized) return false;
  const items = readAll();
  const index = items.findIndex((item) => item.id === id && (item.repo || "") === (repo || ""));
  const current = index >= 0 ? items[index] : { id, repo, title: "", msgs: [], updatedAt: null };
  if (!(current.msgs || []).some((item) => messageKey(item) === messageKey(normalized))) current.msgs = [...(current.msgs || []), normalized];
  if (!current.title && normalized.role === "user") current.title = normalized.content.slice(0, 80);
  current.updatedAt = normalized.at;
  if (index >= 0) items[index] = current; else items.unshift(current);
  return writeAll(items);
}

export function syncConversationCache({ id, repo = "", messages }) {
  if (!id || !Array.isArray(messages)) return false;
  const items = readAll();
  const index = items.findIndex((item) => item.id === id && (item.repo || "") === (repo || ""));
  const current = index >= 0 ? items[index] : { id, repo, title: "", msgs: [], updatedAt: null };
  const serverMessages = messages.map((message) => normalizeMessage(message, "synced")).filter(Boolean).map((message) => ({ ...message, syncState: "synced" }));
  const serverKeys = new Set(serverMessages.map(messageKey));
  const pending = (current.msgs || []).map((message) => normalizeMessage(message)).filter((message) => message?.syncState !== "synced" && !serverKeys.has(messageKey(message)));
  current.msgs = [...serverMessages, ...pending].sort((a, b) => (Date.parse(a.at || "") || 0) - (Date.parse(b.at || "") || 0));
  const firstUser = current.msgs.find((message) => message.role === "user");
  current.title = current.title || firstUser?.content?.slice(0, 80) || "";
  current.updatedAt = current.msgs.at(-1)?.at || current.updatedAt || new Date().toISOString();
  if (index >= 0) items[index] = current; else items.unshift(current);
  return writeAll(items);
}
