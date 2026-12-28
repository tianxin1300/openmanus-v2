import { syncConversationCache } from "./conversation-cache.mjs";
const CONVERSATION_KEY = "v2_conversations";
const CONVERSATION_ID = /^chat-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let conversationMemory = {};
const conversationStreams = new Map();
export function closeConversationStream(id) { const source = conversationStreams.get(id); source?.close(); conversationStreams.delete(id); }
export function closeAllConversationStreams() { for (const source of conversationStreams.values()) source?.close(); conversationStreams.clear(); }
function loadConversations() {
  try { conversationMemory = JSON.parse(localStorage.getItem(CONVERSATION_KEY)) || {}; } catch {}
  return conversationMemory;
}
function saveConversations(next) {
  conversationMemory = next;
  try { localStorage.setItem(CONVERSATION_KEY, JSON.stringify(next)); } catch {}
}
const conversationStorageKey = (repo) => repo || "__no_repo__";
export function setStoredConversationId(repo, id) { if (id) saveConversations({ ...loadConversations(), [conversationStorageKey(repo)]: id }); }
export function storedConversationId(repo) {
  const id = loadConversations()[conversationStorageKey(repo)];
  return typeof id === "string" && id ? id : null;
}
export function clearStoredConversationId(repo) {
  const key = conversationStorageKey(repo), map = loadConversations();
  if (!Object.hasOwn(map, key)) return;
  const next = { ...map }; delete next[key]; saveConversations(next);
}
export function startNewConversation(repo = "") {
  const key = conversationStorageKey(repo), id = "chat-" + crypto.randomUUID();
  saveConversations({ ...loadConversations(), [key]: id });
  return id;
}
export async function withConversation(repo, taskId, options, send) {
  const threadId = typeof options.threadId === "string" ? options.threadId.trim() : "";
  const conversationId = typeof options.conversationId === "string" ? options.conversationId.trim() : "";
  const id = conversationId || threadId;
  if (!id || !CONVERSATION_ID.test(id) || (threadId && conversationId && threadId !== conversationId)) {
    const error = new Error("请先打开或新建一条有效对话，再发送消息。");
    error.code = id ? "conversation_id_invalid" : "conversation_id_required";
    throw error;
  }
  const conversation = { threadId: id, conversationId: id };
  // turnId is the client message id minted by the composer/queue. Never
  // regenerate it here: a fresh id per attempt turns a resend into a
  // duplicate user message.
  const turnId = typeof options.turnId === "string" ? options.turnId.trim() : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(turnId)) {
    const error = new Error("这条消息缺少有效的发送标识，未发送；请重新发送一次。");
    error.code = turnId ? "turn_id_invalid" : "turn_id_required";
    throw error;
  }
  const result = await send({ ...options, ...conversation, turnId });
  if (result?.threadId && result.threadId !== id) {
    const error = new Error("服务器返回的对话标识与当前对话不一致，已保留原对话并停止本次切换。");
    error.code = "conversation_id_conflict"; error.status = 409; throw error;
  }
  // A late reply for a conversation the user already left must not rewrite
  // the stored id or sync cache; the caller confirms via isCurrent (epoch).
  if (typeof options.isCurrent === "function" && options.isCurrent()) {
    if (Array.isArray(result?.task?.messages)) syncConversationCache({ id, repo, messages: result.task.messages });
    saveConversations({ ...loadConversations(), [conversationStorageKey(repo)]: id });
  }
  return result;
}
const ERROR_COPY = {
  turn_id_required: "这条消息缺少有效的发送标识，未发送；请重新发送一次。",
  turn_id_invalid: "这条消息的发送标识无效，未发送；请重新发送一次。",
  provider_all_unavailable: "模型服务暂时不可用，建议稍后再发一次；你这条消息已经保留。",
  provider_timeout: "模型服务暂时不可用，建议稍后再发一次；你这条消息已经保留。",
  provider_network_error: "模型服务暂时不可用，建议稍后再发一次；你这条消息已经保留。",
  provider_rate_limited: "模型服务暂时繁忙，建议稍后再发一次；你这条消息已经保留。",
  provider_rate_limited_no_rotate: "模型服务暂时繁忙，建议稍后再发一次；你这条消息已经保留。",
  mcp_tools_list_failed: "GitHub 工具清单暂时拉取失败，工具未挂载；请稍后再发一次。",
  conversation_id_required: "请先打开或新建一条有效对话，再发送消息。",
  conversation_id_invalid: "当前对话 ID 无效，请从对话列表重新打开后重试。",
  conversation_id_conflict: "当前任务与所打开的对话不匹配，已停止发送；请从原对话列表重新打开。",
  repo_required: "请先选择目标仓库，任务尚未创建。",
  invalid_repository: "仓库名称格式不正确，请使用 owner/repo 格式后重试。",
  repository_not_allowlisted: "目标仓库不在当前 GitHub App 授权范围内，未读取或修改仓库。请在 GitHub App 安装设置中加入该仓库后重试。",
  github_app_access_unavailable: "GitHub App 授权状态暂时无法核验，当前操作已停止，未读取或修改仓库。请检查 Installation 和审计服务后重试。",
  audit_unavailable: "审计记录无法写入，安全要求未满足，操作已停止；没有继续执行仓库修改。请检查审计服务后重试。",
  policy_denied: "当前账号没有执行这项操作的权限，操作已在产生副作用前拒绝。请检查账号权限和仓库授权范围后重试。",
  task_not_found: "找不到这条任务记录，可能已被删除或不属于当前账号；没有对仓库执行操作。请确认任务和仓库后刷新。",
  thread_not_found: "找不到这条对话，可能已归档或不属于当前账号。请从对话列表重新打开。",
  task_cancelled: "任务已取消，本次操作没有继续执行。已完成的部分和分支改动会保留，可从对话中查看后决定下一步。",
  task_update_conflict: "任务状态刚刚被更新，与本次操作冲突，已保留最新状态且没有重复执行。请刷新任务状态后重试。",
  approval_pending: "上一步还在等你批准，批准前我不会执行，也没有对仓库做任何改动。先点卡片的「批准执行」或「拒绝」，处理完再发新消息；这条已留在输入框里。",
  no_pending_approval: "这张审批卡已经处理完了，没有重复执行；结果在对话里，刷新后也保持一致。",
  task_not_active: "任务当前不在可取消状态，任务状态没有改变。请刷新任务卡查看当前进度。",
  command_confirmation_required: "执行命令前需要确认操作范围，命令尚未运行。请核对目标仓库、分支和命令影响后再继续。",
  model_returned_no_patches_for_step: "模型没有生成可应用的文件修改，任务尚未交付；没有文件被写入。请补充目标文件和具体修改要求后重试。",
  step_timeout: "当前模型步骤等待超过 60 秒，系统已尝试切换可用模型，但仍未完成。请检查模型供应商状态后重试。",
  audit_storage_http_500: "审计记录暂时无法写入，安全检查未通过，操作已停止；没有继续执行仓库副作用。请检查审计服务后重试。",
};
export function fallbackErrorMessage(data, status) {
  const code = String(data?.error || "").trim();
  const raw = String(data?.reply || data?.message || "").trim();
  // Known codes always render their human copy; the server message is
  // never passed through raw when it could carry a machine string.
  if (ERROR_COPY[code]) return ERROR_COPY[code];
  if (/^provider_/i.test(code)) return ERROR_COPY.provider_all_unavailable;
  const containsMachineCode = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/i.test(raw);
  if (raw && !containsMachineCode && /[\u3400-\u9fff]/u.test(raw)) return raw;
  if (status === 403) return "当前账号无权执行这项操作，未进行修改。请检查账号权限和仓库授权范围后重试。";
  if (status === 404) return "找不到请求的任务、文件或仓库资源；没有确认任何修改成功。请检查仓库、分支和路径后重试。";
  if (status === 409) return "目标资源状态已经变化，操作没有继续执行。请刷新任务状态并确认目标后重试。";
  if (status >= 500) return "服务暂时无法完成请求，操作已停止，未确认任何修改成功。请查看任务运行记录和审计状态后重试。";
  return "请求未能完成，当前操作没有确认成功。点重试可再试一次；若反复失败，请确认目标仓库和权限后重新发送。";
}

// Transport failures (Safari "Load failed", Chrome "Failed to fetch",
// AbortSignal timeout) never reach the UI raw (invariant 4/7): every
// fetch rejection becomes a classified human sentence with a next step,
// so all error.message surfaces are safe by construction.
export function humanizeTransportError(error) {
  const name = String(error?.name || "");
  const raw = String(error?.message || error || "");
  const timedOut = name === "TimeoutError" || name === "AbortError" || /timed?\s*out/i.test(raw);
  const err = new Error(timedOut
    ? "这一轮等待超时（超时分类），没有确认执行成功，也没有生成审批卡。你这条消息已保留，点重试可再发一次。"
    : "网络连接中断（网络分类），没有确认执行成功，也没有生成审批卡。你这条消息已保留，检查网络后点重试再发一次。");
  err.code = timedOut ? "transport_timeout" : "transport_network_failed";
  err.retryable = true;
  return err;
}

async function request(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      ...options,
      signal: options.signal || AbortSignal.timeout(30000),
      headers: { "content-type": "application/json", ...(options.headers || {}) },
    });
  } catch (error) {
    throw humanizeTransportError(error);
  }
  const text = await response.text().catch(() => "");
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {
    if (response.ok) throw humanizeTransportError(new Error("non_json_response"));
  }
  if (!response.ok) {
    const err = new Error(fallbackErrorMessage(data, response.status));
    err.status = response.status;
    err.code = data.error || "";
    err.data = data;
    throw err;
  }
  // A 2xx body can still carry a machine error code; never let a
  // caller render it raw (segment 3 bare-error sweep).
  if (data && typeof data.error === "string" && data.error && !data.message && !data.reply) {
    data = { ...data, message: fallbackErrorMessage(data, response.status) };
  }
  return data;
}


export const CHAT_TURN_ACTIVE_STATES = ["queued", "planning", "model_turn", "tool_call", "executing", "verifying"];
export function isChatTurnActiveState(state) { return CHAT_TURN_ACTIVE_STATES.includes(state); }
export function chatTurnFinishedResult(queued, data, task) {
  const kind = data?.kind || (data?.state === "awaiting_approval" ? "clarify" : "chat");
  return {
    ...queued, ...data, kind, queuedTask: true,
    threadId: queued?.threadId || task?.taskId, turnId: data?.turnId || queued?.turnId || null,
    reply: data?.reply || "", approvalCard: data?.approvalCard || null,
    pendingAction: data?.pendingAction || null, modelUsed: data?.modelUsed || null,
    generatedFiles: data?.generatedFiles || [], hasToolCalls: Boolean(data?.toolCallCount || data?.approvalCard),
    routeLane: "task", task: task || queued?.task || null,
  };
}
function finishedDataFromTask(task, turnId, notBeforeMs = 0) {
  const turn = task?.chatTurn;
  if (!turn || (turnId && turn.turnId !== turnId)) return null;
  if (isChatTurnActiveState(turn.state)) return null;
  // Approval follow-up: a snapshot from before the decision (the old
  // awaiting_approval park) is not this wait's terminal state.
  if (notBeforeMs && Date.parse(turn.updatedAt || task.updatedAt || "") < notBeforeMs) return null;
  return {
    turnId: turn.turnId, state: turn.state, reply: turn.reply || "",
    approvalCard: turn.pendingAction?.approvalCard || task.pendingAction?.approvalCard || null,
    pendingAction: turn.pendingAction || task.pendingAction || null,
    modelUsed: turn.modelUsed || task.modelUsed || null,
    kind: turn.resultKindBase === "running" ? (turn.state === "awaiting_approval" ? "running_clarify" : "running_chat") : (turn.state === "awaiting_approval" ? "clarify" : "chat"),
    generatedFiles: turn.generatedFiles || [], error: turn.error || undefined,
    retryable: turn.state === "failed", failedStep: turn.failedStep || null,
    toolCallCount: (turn.executedCalls || []).length,
    timingStartedAtMs: turn.timing?.startedAtMs ?? null, timingActiveMs: turn.timing?.activeMs ?? null,
    timingAwaitingMs: turn.timing?.awaitingMs ?? null, timingFinishedAtMs: turn.timing?.finishedAtMs ?? null,
    serverWorkDurationMs: turn.timing?.workDurationMs ?? null,
  };
}
// Waits for one queued turn's terminal event. EventSource drops get a
// visible warning plus automatic reconnect from the last applied seq;
// polling the task record is the fallback that cannot lose the finish.
export function createChatTurnWaiter({ repo, threadId, turnId, afterSeq = 0, notBeforeMs = 0, onStreamEvent, onStreamWarning, pollMs = 1500, fetchTask, EventSourceImpl, maxReconnects = 8, reconnectBaseMs = 1000, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout } = {}) {
  let source = null, lastSeq = Number.isSafeInteger(afterSeq) && afterSeq > 0 ? afterSeq : 0;
  let reconnects = 0, gapAt = null, streamEnded = false;
  // A text approval resumes the ORIGINAL turn under a new message
  // turnId; wait() rebinds the expected finished turnId to queued's.
  let expectedTurnId = turnId || null;
  let settled = false, resolveFinished = null, reconnectTimer = null, warned = false;
  const finished = new Promise((resolve) => { resolveFinished = resolve; });
  const settle = (data) => { if (!settled && data) { settled = true; resolveFinished(data); } };
  function open() {
    const Source = EventSourceImpl || globalThis.EventSource;
    if (typeof Source !== "function" || !threadId || settled || streamEnded) return;
    closeConversationStream(threadId);
    // live=1: this stream opens BEFORE the enqueue POST, when the previous turn is already done; without it the DO ended the stream at open and no intermediate event ever arrived (12:25).
    source = new Source("/api/tasks/" + encodeURIComponent(threadId) + "/events?repo=" + encodeURIComponent(repo) + "&live=1" + (lastSeq ? "&after=" + lastSeq : ""));
    conversationStreams.set(threadId, source);
    source.addEventListener("task", (messageEvent) => {
      try {
        const event = JSON.parse(messageEvent.data);
        if (Number.isSafeInteger(event.seq)) {
          if (lastSeq > 0 && event.seq > lastSeq + 1 && gapAt !== lastSeq) {
            // Seq gap: re-pull from afterSeq so missed events replay
            // in order; a repeated gap (retention) accepts and jumps.
            gapAt = lastSeq;
            onStreamWarning?.("实时连接出现缺口，正在按序号补拉缺失事件…");
            source?.close();
            open();
            return;
          }
          gapAt = null;
          reconnects = 0;
          lastSeq = Math.max(lastSeq, event.seq);
        }
        onStreamEvent?.(event);
        // Ignore finished events from before this wait began (14:30
        // 隔时批准: replaying from seq 0 settled on the OLD
        // awaiting_approval finished, so the real terminal body never
        // arrived live and only a refresh showed it).
        const staleFinished = (Number.isSafeInteger(afterSeq) && afterSeq > 0 && event.seq <= afterSeq)
          || (notBeforeMs && Date.parse(event.at || "") < notBeforeMs);
        if (!staleFinished && event.type === "chat.turn.finished" && (!expectedTurnId || event.data?.turnId === expectedTurnId)) settle(event.data);
      } catch {}
    });
    // Stream end before this turn settled is NOT terminal (12:25: the
    // pre-enqueue stream ended instantly and only polling remained).
    // Reconnect from lastSeq; polling remains the fallback.
    source.addEventListener("end", () => {
      source?.close();
      if (settled) { streamEnded = true; close(); return; }
      reconnects += 1;
      if (reconnects > maxReconnects) { streamEnded = true; return; }
      clearTimeoutImpl(reconnectTimer);
      reconnectTimer = setTimeoutImpl(() => open(), Math.min(15000, reconnectBaseMs * 2 ** (reconnects - 1)));
      reconnectTimer?.unref?.();
    });
    source.onerror = () => {
      if (settled || streamEnded) return;
      source?.close();
      reconnects += 1;
      if (reconnects > maxReconnects) {
        onStreamWarning?.("实时连接多次中断，已停止自动重连；任务仍在服务端继续，正在轮询任务状态…");
        return;
      }
      if (!warned) { warned = true; onStreamWarning?.("连接中断，任务仍在服务端继续，正在自动重连…"); }
      clearTimeoutImpl(reconnectTimer);
      reconnectTimer = setTimeoutImpl(() => { warned = false; open(); }, Math.min(15000, reconnectBaseMs * 2 ** (reconnects - 1)));
      reconnectTimer?.unref?.();
    };
  }
  function close() {
    settled = true;
    streamEnded = true;
    clearTimeoutImpl(reconnectTimer);
    if (conversationStreams.get(threadId) === source) closeConversationStream(threadId);
    else source?.close();
    source = null;
  }
  async function wait(queued) {
    if (queued?.turnId) expectedTurnId = queued.turnId;
    const pollId = queued?.taskId || queued?.threadId || threadId;
    const loadTask = fetchTask || ((id) => request("/api/tasks/" + encodeURIComponent(id) + "?repo=" + encodeURIComponent(repo)));
    let polling = true;
    const poll = (async () => {
      while (polling && !settled) {
        await new Promise((r) => setTimeout(r, pollMs)); // no unref: an awaited waiter must keep its loop alive
        if (!polling || settled) break;
        const task = await loadTask(pollId).catch(() => null);
        const data = finishedDataFromTask(task, queued?.turnId || turnId, notBeforeMs);
        if (data) { settle(data); break; }
      }
    })();
    const data = await finished;
    polling = false;
    void poll;
    const task = await loadTask(pollId).catch(() => null);
    return chatTurnFinishedResult(queued, data, task);
  }
  return { open, close, wait, get lastSeq() { return lastSeq; } };
}
// Refresh/hydrate: a still-active chatTurn re-subscribes and waits for
// its terminal event, then renders through the normal result path.
export async function resumeActiveChatTurn({ task, repo, afterSeq = 0, onStreamEvent, onStreamWarning, isCurrent, onResult, pollMs } = {}) {
  const turn = task?.chatTurn;
  if (!task?.taskId || !turn || !isChatTurnActiveState(turn.state)) return null;
  const waiter = createChatTurnWaiter({ repo, threadId: task.taskId, turnId: turn.turnId, afterSeq, onStreamEvent, onStreamWarning, pollMs });
  waiter.open();
  try {
    const result = await waiter.wait({ kind: "queued_task", threadId: task.taskId, taskId: task.taskId, turnId: turn.turnId, task });
    if (!isCurrent || isCurrent()) onResult?.(result);
    return result;
  } finally { waiter.close(); }
}

// Approval decision follow-up (segment 2): keep the subscription
// open until this turn's chat.turn.finished, then render the final
// reply. A settled explicit turn settles from its snapshot at once.
export async function waitChatTurn({ repo, threadId, turnId, task = null, afterSeq = 0, notBeforeMs = 0, onStreamEvent, onStreamWarning, pollMs } = {}) {
  const settled = finishedDataFromTask(task, turnId, notBeforeMs);
  if (settled) return chatTurnFinishedResult({ threadId, taskId: threadId, turnId, task }, settled, task);
  const waiter = createChatTurnWaiter({ repo, threadId, turnId, afterSeq, notBeforeMs, onStreamEvent, onStreamWarning, pollMs });
  waiter.open();
  try {
    return await waiter.wait({ kind: "queued_task", threadId, taskId: threadId, turnId, task });
  } finally { waiter.close(); }
}

export const api = {
  waitChatTurn,
  session: () => request("/api/session"),
  settings: () => request("/api/settings"),
  updateSettings: (patch) =>
    request("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),
  plugins: () => request("/api/plugins"),
  githubApp: () => request("/api/connections/github/app"),
  startGitHubAppConnection: () => request("/api/connections/github/app/start", { method: "POST", body: "{}" }),
  updateGitHubAppRepositories: (selectedRepositoryIds) =>
    request("/api/connections/github/app/repositories", { method: "PUT", body: JSON.stringify({ selectedRepositoryIds }) }),
  runtimeStatus: () => request("/api/runtime/status"),
  manualDeploy: (repo) =>
    request("/api/runtime/deploy", { method: "POST", body: JSON.stringify({ repo }) }),
  repoFiles: (repo) =>
    request("/api/repo/files?repo=" + encodeURIComponent(repo)),
  repoFile: (repo, path, options = {}) => {
    const p = new URLSearchParams({ repo, path });
    if (options.ref) p.set("ref", options.ref);
    if (Number.isFinite(options.offset)) p.set("offset", String(options.offset));
    if (Number.isFinite(options.limit)) p.set("limit", String(options.limit));
    return request("/api/repo/file?" + p.toString());
  },
  tasks: (repo = "") =>
    request("/api/tasks" + (repo ? "?repo=" + encodeURIComponent(repo) : "")),
  taskDiagnostics: (repo) =>
    request("/api/tasks/diagnostics?repo=" + encodeURIComponent(repo)),
  taskEventsUrl: (id, repo, after = 0, { live = false } = {}) => "/api/tasks/" + encodeURIComponent(id) + "/events?repo=" + encodeURIComponent(repo)
    + (live ? "&live=1" : "") + (Number.isSafeInteger(after) && after > 0 ? "&after=" + after : ""),
  // Stored event log for history hydration: stream=0 returns JSON
  // pages of <=1000 events; page with after=<last seq> until the
  // server's lastSeq is covered (retention caps this at a few pages).
  taskEventHistory: async (id, repo, { signal } = {}) => {
    const events = [];
    let after = 0;
    for (let page = 0; page < 10; page++) {
      const data = await request("/api/tasks/" + encodeURIComponent(id) + "/events?repo=" + encodeURIComponent(repo) + "&stream=0&after=" + after, { signal });
      const batch = Array.isArray(data?.events) ? data.events : [];
      events.push(...batch);
      if (!batch.length || !Number.isSafeInteger(batch.at(-1)?.seq)) break;
      after = batch.at(-1).seq;
      if (Number.isSafeInteger(data?.lastSeq) && after >= data.lastSeq) break;
    }
    return events;
  },
  chat: (message, repo, taskId, options = {}) => withConversation(repo, taskId, options, async (requestOptions) => {
    const conversationId = requestOptions.conversationId || requestOptions.threadId;
    // Open the event stream BEFORE the POST so early narration/tool events
    // cannot race past an unopened EventSource; after=lastSeq resumes from
    // what this client already applied instead of replaying the whole turn.
    requestOptions.onRequestStart?.();
    const waiter = createChatTurnWaiter({ repo, threadId: conversationId, turnId: requestOptions.turnId, afterSeq: requestOptions.afterSeq, onStreamEvent: requestOptions.onStreamEvent, onStreamWarning: requestOptions.onStreamWarning, pollMs: requestOptions.pollMs });
    waiter.open();
    try {
      const result = await request("/api/chat", {
        method: "POST",
        signal: AbortSignal.timeout(90000),
        body: JSON.stringify({
          message, repo, ...(taskId ? { taskId } : {}),
          ...(requestOptions.threadId ? { threadId: requestOptions.threadId } : {}),
          ...(requestOptions.turnId ? { turnId: requestOptions.turnId } : {}),
          ...(requestOptions.conversationId ? { conversationId: requestOptions.conversationId } : {}),
          ...(requestOptions.rootThreadId ? { rootThreadId: requestOptions.rootThreadId } : {}),
          ...(requestOptions.parentTaskId ? { parentTaskId: requestOptions.parentTaskId } : {}),
          ...(requestOptions.ref ? { ref: requestOptions.ref } : {}),
          ...(requestOptions.preferredProvider ? { preferredProvider: requestOptions.preferredProvider } : {}),
          ...(requestOptions.preferredModel ? { preferredModel: requestOptions.preferredModel } : {}),
          ...(requestOptions.approvalMode ? { approvalMode: requestOptions.approvalMode } : {}),
          ...(Array.isArray(requestOptions.attachments) && requestOptions.attachments.length ? { attachments: requestOptions.attachments } : {}),
        }),
      });
      // Task turns enqueue (202 queued_task): keep the EventSource open
      // and wait for this turnId's chat.turn.finished (poll fallback),
      // then hand the caller the same result shape as a sync turn.
      if (result?.kind !== "queued_task") return result;
      return await waiter.wait(result);
    } finally {
      waiter.close();
    }
  }),
  task: (id, repo, options = {}) =>
    request("/api/tasks/" + encodeURIComponent(id) + "?repo=" + encodeURIComponent(repo), { signal: options.signal }),
  taskPlugins: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/plugins?repo=" + encodeURIComponent(repo)),
  updateTask: (id, repo, patch, options = {}) =>
    request("/api/tasks/" + encodeURIComponent(id) + "?repo=" + encodeURIComponent(repo), {
      method: "PATCH",
      signal: options.signal,
      body: JSON.stringify(patch),
    }),
  duplicateTask: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/duplicate?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
  moveTask: (id, repo, targetRepo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/move?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: JSON.stringify({ targetRepo }),
    }),
  diff: (id, repo, options = {}) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/diff?repo=" + encodeURIComponent(repo), { signal: options.signal }),
  logs: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/logs?repo=" + encodeURIComponent(repo)),
  approve: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/approve?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
  approvalDecision: (id, repo, payload) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/approval-decision?repo=" + encodeURIComponent(repo), {
      method: "POST",
      // Decision ack only: execution runs on the alarm lane and the
      // waiter collects chat.turn.finished, so this stays short.
      signal: AbortSignal.timeout(60000),
      body: JSON.stringify(payload || {}),
    }),
  // Failed-turn retry from the failed step: POST re-queues the same
  // turnId, then the waiter collects its chat.turn.finished.
  retryChatTurn: async (id, repo, { turnId = null, onStreamEvent, onStreamWarning } = {}) => {
    const waiter = createChatTurnWaiter({ repo, threadId: id, turnId, onStreamEvent, onStreamWarning });
    waiter.open();
    try {
      const queued = await request("/api/tasks/" + encodeURIComponent(id) + "/chat-turn/retry?repo=" + encodeURIComponent(repo), {
        method: "POST", body: JSON.stringify({ turnId }),
      });
      if (queued?.kind !== "queued_task") return queued;
      return await waiter.wait(queued);
    } finally { waiter.close(); }
  },
  deploy: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/deploy?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
  expireTask: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/expire?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
  deleteTask: (id, repo, options = {}) =>
    request("/api/tasks/" + encodeURIComponent(id) + "?repo=" + encodeURIComponent(repo) + (options.stopFirst ? "&stopFirst=1" : ""), { method: "DELETE" }),
  clearFinishedTasks: (repo) =>
    request("/api/tasks/clear-finished?repo=" + encodeURIComponent(repo), { method: "POST", body: "{}" }),
  cancel: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/cancel?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
  evidence: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/evidence?repo=" + encodeURIComponent(repo)),
  queryEvidence: (repo, { taskId = "", correlationId = "" } = {}) => {
    const q = new URLSearchParams({ repo });
    if (taskId) q.set("taskId", taskId);
    if (correlationId) q.set("correlationId", correlationId);
    return request("/api/evidence?" + q.toString());
  },
  recoverAudit: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/audit/recover?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
};