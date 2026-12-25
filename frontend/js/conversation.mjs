// Stable conversation id per repository. Only the "+" button starts a new one.
const KEY = "v2_conversations";
let memory = {};

function load() {
  try { memory = JSON.parse(localStorage.getItem(KEY)) || {}; } catch {}
  return memory;
}
function save(next) {
  memory = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch {}
}
const storageKey = (repo) => repo || "__no_repo__";

export function conversationFor(repo, threadId) {
  const key = storageKey(repo);
  const map = load();
  if (threadId) {
    save({ ...map, [key]: threadId });
    return { threadId, conversationId: threadId };
  }
  const id = map[key] || "chat-" + crypto.randomUUID();
  save({ ...map, [key]: id });
  return { threadId: id, conversationId: id };
}

export function rememberConversation(repo, threadId) {
  if (threadId) save({ ...load(), [storageKey(repo)]: threadId });
}

export function forgetConversation(id) {
  save(Object.fromEntries(Object.entries(load()).filter(([, value]) => value !== id)));
}

export function startNewConversation(repo = "") {
  const key = storageKey(repo);
  const id = "chat-" + crypto.randomUUID();
  save({ ...load(), [key]: id });
  return id;
}

if (typeof document !== "undefined") {
  document.addEventListener("click", (event) => {
    if (event.target?.closest?.(".home-group-add")) {
      const repo = document.querySelector("#repo")?.value?.trim() || "";
      startNewConversation(repo);
    }
  }, true);
}

export async function withConversation(repo, taskId, options, send) {
  if (taskId) return send(options);
  const conversation = conversationFor(repo, options.threadId);
  const result = await send({ ...options, ...conversation });
  rememberConversation(repo, result.threadId || conversation.threadId);
  return result;
}
