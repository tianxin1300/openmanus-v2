import { api, clearStoredConversationId, closeAllConversationStreams, isChatTurnActiveState, resumeActiveChatTurn, setStoredConversationId, startNewConversation, storedConversationId } from "./api.mjs"; import { cacheConversationMessage, syncConversationCache, readConversationCache } from "./conversation-cache.mjs"; import { t } from "./i18n.mjs";
import { showDiff } from "./diff.mjs"; import { isTerminalStatus, renderIdleProgress, renderProgress } from "./progress.mjs";
import { createContextSheet } from "./context-sheet.mjs"; import { createHomeView, bindComposerInputs } from "./home.mjs";
import { shortRepoName, uniqueRepos } from "./icons.mjs"; import { createToolsSheet } from "./tools-sheet.mjs";
import { createItemSheet } from "./item-sheet.mjs"; import { createSettingsSheet } from "./settings-sheet.mjs";
import { createWelcomeElement, createMessageElement, enhanceAssistantMessage, messageAtFromResult, upsertMessageElement, setQueuedStatus as setQueuedStatusLine, clearQueuedStatus as clearQueuedStatusLine } from "./messages.mjs"; import { createMenuControllers, createApprovalMenus, normalizeMode } from "./menus.mjs";
import { createFileViewer } from "./file-viewer.mjs"; import { renderFixtureView } from "./fixture.mjs";
import { createWorkSummary, createAssistantStream } from "./task-panel.mjs"; import { mountHistoryHosts } from "./history-hydrate.mjs";
import { createSendQueue } from "./send-queue.mjs"; import { createConversationSwitch, createConversationLoader, createThreadBindingBar, unmountConversationView } from "./conversation-switch.mjs";
import { createApprovalCardElement, createApprovalDecisionHandler, mountResolvedApprovalLines } from "./approval-card.mjs"; function renderApprovalCard(card, targetRepo, taskId) {
  const conv = $("#conversation"); if (!conv || !card) return;
  // Resolved line terminal (no re-expand on replay); live card keeps position.
  if (card.actionId) { const esc = CSS.escape(String(card.actionId)); if (conv.querySelector?.(`.approval-card-resolved-line[data-action-id="${esc}"]`) || conv.querySelector?.(`.approval-card[data-action-id="${esc}"]`)) return; }
  const epoch = switcher.current(); const el = createApprovalCardElement({ card, onDecision: createApprovalDecisionHandler({
    card, taskId, targetRepo, api, workSummary, isCurrent: () => switcher.isCurrent(epoch),
    getTurnId: () => activeChatThread?.lastTurnId || currentTask?.lastTurnId || "",
    onStreamEvent: (event) => { if (!switcher.isCurrent(epoch)) return; if (event?.type === "tool.approval.requested" && event.data?.approvalCard?.status === "pending") renderApprovalCard(event.data.approvalCard, targetRepo, taskId); if (event?.type === "assistant.delta") assistantStream.applyDelta(event.data); if (workSummary.hasWork(taskId)) assistantStream.attachSummary(assistantStream.getSummaryHost() || workSummary.createHost(taskId)); },
    onResolved: (res) => {
      if (res.boundPrCleared || res.boundPr?.state === "closed") { boundPr = null; if (currentTask?.pr) currentTask.pr = null; } else if (res.boundPr) boundPr = res.boundPr;
      if (res.task) activeChatThread = res.task; syncThreadBindingBar(); assistantStream.finish({ keepSummary: false });
      if (res.reply) { const msgEl = addMessage("assistant", res.reply, { modelUsed: res.modelUsed, turnId: res.turnId || undefined, at: messageAtFromResult(res) || undefined, ...(res.state === "failed" ? { failedTurn: { taskId, repo: targetRepo, turnId: res.turnId } } : {}) }); if (workSummary.hasWork(taskId, res.turnId || undefined)) { const host = workSummary.createHost(taskId, res.turnId || undefined); msgEl?.querySelector?.(".msg-body")?.before?.(host); } }
      if (res.approvalCard?.status === "pending") renderApprovalCard(res.approvalCard, targetRepo, taskId); },
  }) }); if (card.actionId) el.dataset.actionId = String(card.actionId); conv.append(el); conv.scrollTop = conv.scrollHeight;
}
import { isChatThread, syncThreadUrl, restoreTaskThread, notifyTaskTransition, runTaskCancel, runShowDiff, runTaskApprove, runTaskDeploy, runAuditRecover, renderConversationLoadError, showToast, createChatTurnRetryHandler } from "./task-actions.mjs";
const $ = (s) => document.querySelector(s);
const homeViewEl = $("#home-view"); const chatViewEl = $("#chat-view"); const panel = $("#progress-panel"); const input = $("#message"); const sendBtn = $("#send"); const approveBtn = $("#approve-task"); const approveCancelBtn = $("#approve-cancel"); const deployBtn = $("#deploy-task"); const approvalModeBtn = $("#approval-mode-btn"); const approvalModeMenu = $("#approval-mode-menu"); const homeApprovalBtn = $("#home-approval-mode-btn"); const homeApprovalMenu = $("#home-approval-mode-menu"); const attachmentChipsEl = $("#attachment-chips"); const homeAttachmentChipsEl = $("#home-attachment-chips"); const homeInput = $("#home-message"); const homeSendBtn = $("#home-send"); const topbarTitleEl = $("#topbar-title"); const topbarDotEl = $("#topbar-dot");
let currentTask = null; let activeChatThreadId = null; let activeChatThread = null, rootThreadId = null, lastWorkTaskId = null, boundBranch = "", boundPr = null, boundBranchState = "none";
const getActiveThread = () => currentTask || activeChatThread; let lastDiffData = null; let sending = false; let conversationLoading = false; let expanded = false;
const switcher = createConversationSwitch();
let sendingEpoch = 0;
const epochGuard = () => { const epoch = switcher.current(); return () => switcher.isCurrent(epoch); };
let confirmApproveArmed = false;
let lastUserPrompt = "";
let allowedRepos = [];
let githubApp = { status: "not_connected", repositories: [] };
let selectedModel = { provider: "", model: "" };
let attachments = [];
let userSettings = {
  approvalMode: normalizeMode(localStorage.getItem("v2_approval_mode")),
  showArchived: localStorage.getItem("v2_show_archived") === "1",
  alertIntensity: localStorage.getItem("v2_alert_intensity") || "normal",
  fontSize: localStorage.getItem("v2_font_size") || "md",
  providerOrder: [], defaultProvider: "", defaultModel: "", rotateKeysOn429: true, activeRepo: "",
};
const notifiedStates = new Set(); function repo() { return $("#repo").value.trim(); } function setRepo(next) { $("#repo").value = next || ""; syncTopbar(); } function renderTopbarRepositories() {
  menus["renderTopbarRepos"]();
  const list = $("#topbar-repo-list"), all = document.createElement("button");
  all.type = "button"; all.className = "popover-item" + (!repo() ? " active" : ""); all.textContent = t("allRepositories");
  all.addEventListener("click", () => { setRepo(""); $("#topbar-menu").hidden = true; $("#topbar-title-btn").setAttribute("aria-expanded", "false"); renderTopbarRepositories(); homeView?.refresh?.(); });
  list?.prepend(all);
}
async function refreshGitHubApp() { githubApp = await api.githubApp(); allowedRepos = uniqueRepos((githubApp.repositories || []).filter((item) => item.selected).map((item) => item.fullName)); if (repo() && !allowedRepos.includes(repo())) setRepo(allowedRepos[0] || ""); renderTopbarRepositories(); homeView?.renderGroups?.(); return githubApp; }
async function startGitHubApp() { try { const result = await api.startGitHubAppConnection(); if (!result.authorizeUrl) throw new Error("暂时无法启动 GitHub 授权，请稍后重试。"); location.assign(result.authorizeUrl); } catch { showToast(t("connectFailed")); } }
function showHomeView(opts = {}) { homeViewEl.hidden = false; chatViewEl.hidden = true; if (!opts.skipRefresh) homeView.refresh(); } function showChatView() { homeViewEl.hidden = true; chatViewEl.hidden = false; } function syncTopbar() {
  const r = repo();
  topbarTitleEl.textContent = r ? (shortRepoName(r) || r) : t("allRepositories");
  topbarTitleEl.title = r || t("allRepositories");
  topbarDotEl.dataset.state = currentTask ? (panel.dataset.state || "active") : "idle";
}
function applyAppearance() { document.documentElement.dataset.alert = userSettings.alertIntensity || "normal"; document.documentElement.dataset.font = userSettings.fontSize || "md"; }
function applySettings(next, providersObj = null) {
  if (!next) return;
  userSettings = {
    ...userSettings,
    ...next,
    approvalMode: normalizeMode(next.approvalMode ?? userSettings.approvalMode),
  };
  localStorage.setItem("v2_approval_mode", userSettings.approvalMode);
  localStorage.setItem("v2_show_archived", userSettings.showArchived ? "1" : "0");
  localStorage.setItem("v2_alert_intensity", userSettings.alertIntensity || "normal");
  localStorage.setItem("v2_font_size", userSettings.fontSize || "md");
  if (userSettings.activeRepo && !repo()) setRepo(userSettings.activeRepo);
  if (providersObj) menus.setConfiguredProviders(providersObj);
  applyAppearance();
  approvalMenus.sync();
}
function renderAttachments() {
  for (const box of [attachmentChipsEl, homeAttachmentChipsEl]) {
    if (!box) continue;
    box.replaceChildren(); box.hidden = attachments.length === 0;
    attachments.forEach((att, idx) => {
      const chip = document.createElement("span"); chip.className = "att-chip";
      const text = document.createElement("span"); text.textContent = (att.kind === "mention" ? "@" : "") + (att.path || att.name);
      const rm = document.createElement("button"); rm.type = "button"; rm.setAttribute("aria-label", "移除"); rm.textContent = "×";
      rm.addEventListener("click", () => { attachments.splice(idx, 1); renderAttachments(); });
      chip.append(text, rm); box.append(chip);
    });
  }
}
function addAttachment(item) {
  if (!item) return;
  const key = (item.kind || "") + ":" + (item.path || item.name);
  if (attachments.some((a) => (a.kind || "") + ":" + (a.path || a.name) === key)) return;
  if (attachments.length >= 8) return addMessage("assistant", "单次最多附加 8 项。");
  attachments.push(item); renderAttachments(); input.focus();
}
const syncThreadBindingBar = createThreadBindingBar({ element: () => $("#thread-binding-bar"), getState: () => ({ boundBranch, boundPr, boundBranchState, currentTask }) });
function syncComposerMode() { const active = currentTask && !isTerminalStatus(currentTask.status) && currentTask.status !== "AWAITING_APPROVAL"; input.placeholder = active ? "补充或纠偏" : "任何事都可以提问"; }
function resetApproveArm() { confirmApproveArmed = false; approveBtn.textContent = userSettings.approvalMode === "pr_only" ? "批准并合并" : "批准此 PR"; approveBtn.classList.remove("armed"); approveCancelBtn.hidden = true; }
const fileViewer = createFileViewer({ api, getRepo: repo, getTask: () => currentTask });
const menus = createMenuControllers({ getAllowedRepos: () => allowedRepos, getRepo: repo, onSelectRepo: (next) => setRepo(next), onSelectModel: (m) => { selectedModel = m; }, onOpenHistory: () => contextSheet.open("history"), onClearChat: () => newConversation() });
const safeModelLabel = (value) => /^ep-/i.test(String(value || "").trim()) ? "火山模型（接口未返回名称）" : String(value || "").trim().split("/").filter(Boolean).pop();
const safeMessageMeta = (meta) => { if (!meta?.modelUsed?.model) return meta; const used = meta.modelUsed, label = safeModelLabel, rot = used.rotation, realRot = rot?.from && rot?.to && label(rot.from) !== label(rot.to), model = realRot ? label(rot.from) + " → " + label(rot.to) + " · " + String(rot.reason || "上游不可用") : label(used.model); return { ...meta, modelUsed: { ...used, model, ...(realRot ? {} : { rotation: undefined }) } }; };
function buildMessage(role, text, meta = {}) {
  if (role === "user") lastUserPrompt = String(text ?? "");
  const stampedMeta = meta.at || meta.restored ? meta : { ...meta, at: new Date().toISOString() };
  const el = createMessageElement({ role, text, meta: safeMessageMeta(stampedMeta), fallbackPrompt: lastUserPrompt,
    onRetry: (promptText) => {
      if (currentTask && (isTerminalStatus(currentTask.status) || currentTask.status === "AWAITING_APPROVAL")) currentTask = null;
      input.value = promptText; $("#composer").requestSubmit();
    },
    onRetryTurn: (failedTurn) => createChatTurnRetryHandler({ api, addMessage, renderApprovalCard, isCurrent: epochGuard(), onTask: (task) => { activeChatThread = task; workSummary.refresh(task); } })(failedTurn),
    onOpenDiffFile: (file, allFiles) => {
      const diffPayload = lastDiffData?.diff?.length ? lastDiffData : { branch: currentTask?.branch || "main", headSha: currentTask?.headSha || "", diff: allFiles };
      fileViewer.openReview(diffPayload, { focusPath: file.path, mode: "diff" });
    },
    onOpenFilePath: (filePath) => {
      const inDiff = lastDiffData?.diff?.some((f) => f.path === filePath);
      if (inDiff) fileViewer.openReview(lastDiffData, { focusPath: filePath, mode: "diff" });
      else fileViewer.openFileTab(filePath, "full");
    },
    knownRepos: allowedRepos, repo: repo(),
    prStatuses: currentTask?.pr?.number ? { [currentTask.pr.number]: (currentTask.pr.state === "closed" && !currentTask.pr.merged) ? "closed" : (currentTask.pr.state === "open" || currentTask.pr.merged === false || currentTask.status === "AWAITING_APPROVAL") ? "awaiting" : (currentTask.status === "DELIVERED" && (currentTask.mergeSha || currentTask.pr.merged)) ? "merged" : currentTask.status === "CANCELLED" ? "closed" : "awaiting" } : {},
  });
  return el;
}
function addMessage(role, text, meta = {}, { pendingCache = null } = {}) {
  const conv = $("#conversation");
  $("#welcome")?.remove();
  const el = buildMessage(role, text, meta);
  // One bubble per turnId+role: optimistic, streamed, final and restored
  // copies upsert in place instead of stacking duplicates.
  upsertMessageElement(conv, el, { role, turnId: meta.turnId || "" });
  if (pendingCache && !cacheConversationMessage({ id: pendingCache.threadId, repo: pendingCache.repo, message: { role, content: String(text ?? ""), at: meta.at, turnId: meta.turnId } })) showToast("本地消息缓存失败；当前消息仅在页面内可见，请勿刷新或关闭页面。");
  conv.scrollTop = conv.scrollHeight;
  return el;
}
function setQueuedStatus(turnId) { return setQueuedStatusLine($("#conversation"), turnId); }
function clearQueuedStatus(turnId) { clearQueuedStatusLine($("#conversation"), turnId); }
function notifyTransition(task) {
  notifyTaskTransition({ task, notifiedStates, addMessage, api, isCurrent: epochGuard(), onDiffReady: (d) => { lastDiffData = d; } });
}
function paint(task, { notify = false } = {}) {
  const prevStatus = currentTask?.status;
  currentTask = task;
  if (Array.isArray(task.diff) && task.diff.length) {
    lastDiffData = { branch: task.branch || "main", headSha: task.headSha || "", diff: task.diff };
  }
  if (task.status === "AWAITING_APPROVAL" && prevStatus !== "AWAITING_APPROVAL") expanded = true;
  if ((task.status === "FAILED" && prevStatus !== "FAILED") || (task.status === "PARTIALLY_DELIVERED" && prevStatus !== "PARTIALLY_DELIVERED")) expanded = true;
  if (task.status !== "AWAITING_APPROVAL" && confirmApproveArmed) resetApproveArm();
  renderProgress(panel, task, expanded, { api, onRecoverAudit: (btn) => runAuditRecover({ api, task: currentTask, addMessage, paint, btn, isCurrent: epochGuard() }) });
  if (task.rootThreadId) rootThreadId = task.rootThreadId; if (task.taskId) lastWorkTaskId = task.taskId; if (task.branch || task.boundBranch || task.inheritBranch) boundBranch = task.branch || task.boundBranch || task.inheritBranch; if (task.pr?.number || task.boundPr?.number || task.inheritPr?.number) boundPr = task.pr?.number ? task.pr : (task.boundPr?.number ? task.boundPr : task.inheritPr); if (task.branchState) boundBranchState = task.branchState; syncComposerMode(); syncTopbar(); syncThreadBindingBar();
  if (!selectedModel.provider && task.modelUsed?.model) menus.renderModelLabel(task.modelUsed);
  if (notify) notifyTransition(task);
}
// Every switch / new chat / return home / clear begins a new epoch,
// aborts the previous load, closes streams and unmounts the old DOM
// synchronously before any new content can appear.
function beginSwitch(placeholder) {
  const txn = switcher.begin();
  assistantStream.finish({ keepSummary: false });
  closeAllConversationStreams();
  workSummary.closeAll();
  currentTask = null; activeChatThreadId = null; activeChatThread = null;
  rootThreadId = null; lastWorkTaskId = null; boundBranch = ""; boundPr = null;
  boundBranchState = "none"; lastDiffData = null; expanded = false;
  conversationLoading = false; sending = false; sendingEpoch = 0; sendQueue.clear();
  sendBtn.disabled = false; if (homeSendBtn) homeSendBtn.disabled = false;
  attachments = []; lastUserPrompt = "";
  unmountConversationView({ conversation: $("#conversation"), placeholder, inputs: [input], attachmentBoxes: [attachmentChipsEl, homeAttachmentChipsEl] });
  renderIdleProgress(panel); resetApproveArm();
  syncComposerMode(); syncTopbar(); syncThreadBindingBar();
  return txn;
}
function clearConversation() {
  beginSwitch(createWelcomeElement());
  syncThreadUrl(repo(), "");
}
function newConversation() {
  clearConversation();
  activeChatThreadId = startNewConversation(repo());
  rootThreadId = activeChatThreadId;
  showChatView();
  input.focus();
}
function followTask(task, targetRepo) { workSummary.track({ ...task, repo: targetRepo }); }
const handleCancel = () => runTaskCancel({ api, task: currentTask, addMessage, paint, isCurrent: epochGuard() });
const handleShowDiff = () => runShowDiff({ api, task: currentTask, addMessage, fileViewer, isCurrent: epochGuard() });
const executeApprove = () => runTaskApprove({ api, task: currentTask, approveBtn, approveCancelBtn, resetApproveArm, notifiedStates, addMessage, paint, isCurrent: epochGuard(), onTaskUpdated: (latest, opts) => workSummary.refresh(latest, opts) });
const contextSheet = createContextSheet({
  api,
  getRepo: repo,
  getAllowedRepos: () => allowedRepos,
  onChangeRepo: (next) => { setRepo(next); renderTopbarRepositories(); },
  onAddAttachment: addAttachment,
  onSelectTask: (item) => loadTaskById(item.taskId, item.repo || repo(), { markRead: true }),
  onShowDiff: handleShowDiff,
  onCancelTask: handleCancel,
  onClearChat: () => newConversation(),
  onNotice: (msg) => addMessage("assistant", msg),
});
const toolsSheet = createToolsSheet({
  api,
  t,
  getGitHubApp: () => githubApp,
  onConnectGitHub: startGitHubApp,
  onGitHubAppUpdated: (data, options = {}) => {
    githubApp = data;
    allowedRepos = uniqueRepos((data.repositories || []).filter((item) => item.selected).map((item) => item.fullName)); if (repo() && !allowedRepos.includes(repo())) setRepo(allowedRepos[0] || "");
    renderTopbarRepositories();
    if (options.refreshHome) homeView?.refresh?.();
    else homeView?.renderGroups?.();
  },
  getRepo: repo,
  getTask: () => currentTask,
  onMentionFile: (path) => addAttachment({ kind: "mention", name: path, path }),
  onOpenFileViewer: (path, mode, diffPayload) => {
    if (diffPayload) fileViewer.openReview(diffPayload, { focusPath: path || "", mode: mode || "diff" });
    else if (path) fileViewer.openFileTab(path, mode || "full");
  },
});
const itemSheet = createItemSheet({
  api,
  getAllowedRepos: () => allowedRepos,
  onChanged: () => homeView.refresh(),
  onNotice: showToast,
  onOpenTask: (item) => loadTaskById(item.taskId, item.repo, { markRead: true }),
  onThreadUpdated: (updated) => {
    if (currentTask?.taskId === updated.taskId) currentTask = { ...currentTask, ...updated };
    if (activeChatThread?.taskId === updated.taskId) activeChatThread = { ...activeChatThread, ...updated };
  },
  onDeleted: (item) => { homeView.removeTaskCache(item.taskId); if (currentTask?.taskId === item.taskId || activeChatThread?.taskId === item.taskId) { clearStoredConversationId(item.repo || repo()); clearConversation(); showHomeView({ skipRefresh: true }); } },
  onMoved: ({ taskId, repo: nextRepo, task }) => {
    if (currentTask?.taskId === taskId || activeChatThread?.taskId === taskId) {
      if (currentTask?.taskId === taskId) currentTask = { ...currentTask, ...(task || {}), repo: nextRepo };
      if (activeChatThread?.taskId === taskId) activeChatThread = { ...activeChatThread, ...(task || {}), repo: nextRepo };
      setRepo(nextRepo);
      renderTopbarRepositories();
      syncThreadUrl(nextRepo, taskId);
    }
  },
});
const homeView = createHomeView({
  api,
  getAllowedRepos: () => allowedRepos,
  getShowArchived: () => Boolean(userSettings.showArchived),
  onNewChat: () => newConversation(),
  onEnterRepo: (nextRepo) => { setRepo(nextRepo); renderTopbarRepositories(); },
  onOpenTask: (item) => loadTaskById(item.taskId, item.repo, { markRead: true }),
  onOpenItemMenu: (item) => itemSheet.open(item),
  onOpenTools: (target) => toolsSheet.open(target),
  onOpenSettings: () => settingsSheet.open(),
  onOpenArchived: (items) => itemSheet.openArchived(items),
});
const settingsSheet = createSettingsSheet({
  api,
  getSettings: () => userSettings,
  applySettings,
  getAllowedRepos: () => allowedRepos,
  getRepo: repo,
  onChangeRepo: (next) => { setRepo(next); renderTopbarRepositories(); },
  onRefreshHome: () => homeView.renderGroups(),
});
const assistantStream = createAssistantStream({ container: $("#conversation"), createElement: createMessageElement });
const workSummary = createWorkSummary({ api, getRepo: repo, onListChanged: () => homeView.refresh(), onTaskEvent: (taskId, taskRepo, event) => { if (event?.type === "assistant.delta") return; const epoch = switcher.current(); const isActive = taskId === activeChatThreadId || taskId === activeChatThread?.taskId || taskId === currentTask?.conversationThreadId; if (!isActive) return; const turnId = String(event?.data?.turnId || ""); const turnMsg = turnId ? document.querySelector?.(`#conversation .message.assistant[data-turn-id="${CSS.escape(turnId)}"]`) : null; if (turnMsg && workSummary.hasWork(taskId, turnId)) { const host = workSummary.createHost(taskId, turnId); if (host.parentElement !== turnMsg) turnMsg.querySelector?.(".msg-body")?.before?.(host); } else if (workSummary.hasWork(taskId)) assistantStream.attachSummary(assistantStream.getSummaryHost() || workSummary.createHost(taskId)); if (currentTask?.taskId === taskId) api.task(taskId, taskRepo).then((task) => { if (switcher.isCurrent(epoch) && currentTask?.taskId === taskId) paint(task, { notify: true }); }).catch(() => {}); } });
function setThreadState(patch) {
  if ("activeChatThreadId" in patch) activeChatThreadId = patch.activeChatThreadId;
  if ("activeChatThread" in patch) activeChatThread = patch.activeChatThread;
  if ("rootThreadId" in patch) rootThreadId = patch.rootThreadId;
  if ("lastWorkTaskId" in patch) lastWorkTaskId = patch.lastWorkTaskId;
  if ("boundBranch" in patch) boundBranch = patch.boundBranch;
  if ("boundPr" in patch) boundPr = patch.boundPr;
  if ("boundBranchState" in patch) boundBranchState = patch.boundBranchState;
  if ("expanded" in patch) expanded = patch.expanded;
}
const conversationLoader = createConversationLoader({
  api, switcher, beginSwitch, buildMessage, conversationEl: () => $("#conversation"),
  setThreadState, setConversationLoading: (v) => { conversationLoading = v; },
  setRepo, showChatView, syncComposerMode, syncTopbar, syncThreadBindingBar,
  idleProgress: () => renderIdleProgress(panel), paint, followTask, renderApprovalCard,
  notifiedStates, getSelectedModel: () => selectedModel, menus: () => menus, homeView: () => homeView,
  clearConversation, showHomeView, setLastDiffData: (d) => { lastDiffData = d; },
  cache: { read: readConversationCache, sync: syncConversationCache },
  stored: { set: setStoredConversationId, clear: clearStoredConversationId },
  hydrateHistory: async (task, targetRepo, isCurrent) => { const taskId = task.conversationThreadId || task.taskId;
    const events = await api.taskEventHistory(taskId, targetRepo).catch(() => []); if (!isCurrent()) return;
    mountResolvedApprovalLines(events);
    const live = isChatTurnActiveState(task.chatTurn?.state) || task.chatTurn?.state === "awaiting_approval" || task.status === "AWAITING_APPROVAL" || task.pendingAction?.approvalCard?.status === "pending";
    const result = events.length ? workSummary.hydrate(taskId, events, task.messages || [], { repo: targetRepo, liveTurnId: live ? (task.chatTurn?.turnId || task.lastTurnId || "") : "" }) : null;
    if (result && isCurrent()) mountHistoryHosts({ workSummary, taskId, turnIds: result.turnIds, legacyTurnId: result.legacyTurnId });
    if (isChatTurnActiveState(task.chatTurn?.state)) void resumeActiveChatTurn({ task: { ...task, taskId }, repo: targetRepo, afterSeq: workSummary.lastSeq(taskId), isCurrent, onStreamWarning: (m) => showToast(m), onStreamEvent: (event) => { if (!isCurrent()) return; workSummary.event(taskId, event); if (event?.type === "assistant.delta") assistantStream.applyDelta(event.data); if (workSummary.hasWork(taskId)) assistantStream.attachSummary(assistantStream.getSummaryHost() || workSummary.createHost(taskId)); }, onResult: (res) => { if (res.task) workSummary.refresh(res.task); if (res.reply) addMessage("assistant", res.reply, { modelUsed: res.modelUsed, turnId: res.turnId || undefined }); if (res.approvalCard?.status === "pending") renderApprovalCard(res.approvalCard, targetRepo, taskId); } }); },
  actions: { isChatThread, restoreTaskThread, renderConversationLoadError, syncThreadUrl, showToast },
});
const loadTaskById = (id, targetRepo, opts) => conversationLoader.load(id, targetRepo, opts);
$("#chat-more-btn")?.addEventListener("click", () => {
  const thread = getActiveThread();
  if (thread) itemSheet.open(thread);
  else showToast("当前暂无可操作的对话记录");
});
$("#chat-tools-btn").addEventListener("click", () => toolsSheet.open("main"));
$("#nav-back").addEventListener("click", () => { const fromRepo = activeChatThread?.repo || currentTask?.repo || repo(); clearConversation(); clearStoredConversationId(fromRepo); clearStoredConversationId(repo()); showHomeView(); });
async function runPrompt(text, explicitRepo, queuedItem = null) {
  if (!queuedItem && document.querySelector?.("#conversation .approval-card[data-status=\"pending\"]")) { showToast("上一步还在等你批准：先点卡片的「批准执行」或「拒绝」，处理完再发新消息。这条已留在输入框里。"); if (!input.value) input.value = text; return; } // waiting口径: no new turn over parked card
  const targetRepo = explicitRepo || repo() || allowedRepos[0] || ""; const activeRepo = currentTask?.repo || activeChatThread?.repo || "";
  if (activeRepo && targetRepo && activeRepo !== targetRepo) {
    clearConversation();
    activeChatThreadId = startNewConversation(targetRepo);
    rootThreadId = activeChatThreadId;
  }
  if (targetRepo && targetRepo !== repo()) setRepo(targetRepo);
  const activeTaskId = currentTask && !isTerminalStatus(currentTask.status) && currentTask.status !== "AWAITING_APPROVAL"
    ? currentTask.taskId : null;
  const sentAttachments = queuedItem ? queuedItem.attachments : [...attachments];
  if (!queuedItem) { attachments = []; renderAttachments(); }
  const mentions = sentAttachments.filter((a) => a.kind === "mention" && !text.includes(a.path || a.name))
    .map((a) => "@" + (a.path || a.name)).join(" ");
  const conversationId = activeChatThreadId || activeChatThread?.taskId || currentTask?.conversationThreadId || currentTask?.rootThreadId || rootThreadId;
  if (!conversationId) { showToast("当前没有已打开的有效对话，请先从对话列表打开或新建一条。"); return; }
  const epoch = switcher.current();
  const isCurrent = () => switcher.isCurrent(epoch) && activeChatThreadId === conversationId;
  const turnId = queuedItem?.turnId || crypto.randomUUID();
  if (queuedItem) clearQueuedStatus(turnId);
  if (!queuedItem?.rendered) addMessage("user", mentions ? text + "\n" + mentions : text, { turnId, at: new Date().toISOString() }, { pendingCache: { threadId: conversationId, repo: targetRepo } });
  // Send stays enabled while a turn runs; submits queue.
  sending = true; sendingEpoch = epoch;
  try {
    assistantStream.begin(turnId);
    const chatRequest = api.chat(text, targetRepo, activeTaskId, {
      turnId,
      afterSeq: workSummary.lastSeq(conversationId),
      threadId: conversationId,
      conversationId,
      rootThreadId: rootThreadId || conversationId,
      parentTaskId: activeTaskId || lastWorkTaskId || undefined,
      ref: boundBranch || currentTask?.branch || undefined,
      preferredProvider: selectedModel.provider || undefined, preferredModel: selectedModel.model || undefined,
      approvalMode: userSettings.approvalMode, attachments: sentAttachments, isCurrent,
      onRequestStart: () => { workSummary.resetTurn(conversationId, { turnId }); workSummary.track({ taskId: conversationId, repo: targetRepo, status: "RUNNING", chatTurnState: "planning", turnId, instruction: text }, { subscribe: false }); },
      onStreamWarning: (m) => { if (isCurrent()) showToast(m); },
      onStreamEvent: (event) => { if (!isCurrent()) return; if (event?.type === "tool.approval.requested" && event.data?.approvalCard?.status === "pending") renderApprovalCard(event.data.approvalCard, targetRepo, conversationId); const accepted = workSummary.event(conversationId, event); if (!accepted) return; if (event?.type === "assistant.delta") assistantStream.applyDelta(event.data); if (workSummary.hasWork(conversationId)) assistantStream.attachSummary(assistantStream.getSummaryHost() || workSummary.createHost(conversationId)); },
    });
    const result = await chatRequest;
    if (!isCurrent()) return;
    if (result.kind === "queued") { // live turn elsewhere: requeue same turnId
      assistantStream.finish();
      sendQueue.requeue({ text, explicitRepo: targetRepo, turnId, attachments: sentAttachments, rendered: true });
      setQueuedStatus(turnId);
      return;
    }
    assistantStream.finish({ keepSummary: false });
    if (result.task) workSummary.refresh({ ...result.task, chatTurnState: result.task.chatTurn?.state || result.state || "done" });
    if (activeTaskId && ["running_chat", "running_clarify", "running_correction", "running_cancelled", "running_new_task"].includes(result.kind)) {
      if (result.kind === "running_new_task" && result.spawnedTask?.taskId) workSummary.track({ taskId: result.spawnedTask.taskId, repo: targetRepo, status: result.spawnedTask.status || "CONTEXT_BOUND", instruction: text });
      if (typeof result.reply === "string" && result.reply.trim()) addMessage("assistant", result.reply, { at: messageAtFromResult(result, turnId) || undefined, turnId });
      if (result.task) paint(result.task);
      if (result.approvalCard?.status === "pending") renderApprovalCard(result.approvalCard, targetRepo, result.threadId || result.task?.taskId || conversationId);
      else if (currentTask?.taskId && currentTask?.repo) {
        try { const latest = await api.task(currentTask.taskId, currentTask.repo); if (isCurrent()) paint(latest); } catch {}
      }
    } else if (result.kind === "chat" || result.kind === "clarify") {
      if (result.toolCache?.status === "hit") showToast("GitHub 工具清单：缓存命中（10 分钟内未重新拉取）");
      if (result.rootThreadId) rootThreadId = result.rootThreadId;
      if (result.lastWorkTaskId) lastWorkTaskId = result.lastWorkTaskId;
      if (result.boundBranch) boundBranch = result.boundBranch;
      if (result.boundPrCleared || result.boundPr?.state === "closed") { boundPr = null; if (currentTask?.pr) currentTask.pr = null; } else if (result.boundPr) boundPr = result.boundPr;
      if (result.branchState) boundBranchState = result.branchState;
      if (result.threadId) { if (result.threadId !== conversationId) throw Object.assign(new Error("服务器返回了不同的对话标识，原对话已保留。"), { code: "conversation_id_conflict", status: 409 }); activeChatThreadId = conversationId; activeChatThread = result.task || { taskId: conversationId, repo: targetRepo, status: "CHAT", threadType: "chat", instruction: text, messages: [{ role: "user", content: text, at: new Date().toISOString(), turnId }, { role: "assistant", content: result.reply || "", at: new Date().toISOString(), turnId }], updatedAt: new Date().toISOString() }; syncThreadUrl(targetRepo, conversationId); }
      const isTaskTurn = Boolean(result.routeLane === "task" || result.hasToolCalls || result.commandExecution || result.toolCalls?.length || workSummary.hasWork(conversationId));
      if (isTaskTurn && result.task) workSummary.refresh({ ...result.task, chatTurnState: result.task.chatTurn?.state || result.state || "done" });
      syncThreadBindingBar();
      renderIdleProgress(panel);
      if (!selectedModel.provider && result.modelUsed?.model) menus.renderModelLabel(result.modelUsed);
      const msgEl = enhanceAssistantMessage(addMessage("assistant", result.reply || result.question || "", { modelUsed: result.modelUsed, retryText: text, turnId, at: messageAtFromResult(result, turnId) || undefined, ...((result.state === "failed" || result.retryable) ? { failedTurn: { taskId: result.threadId || conversationId, repo: targetRepo, turnId } } : {}) }), result.generatedFiles);
      if (isTaskTurn && workSummary.hasWork(conversationId)) { const host = workSummary.createHost(conversationId); msgEl.querySelector?.(".msg-body")?.before?.(host); }
      if (result.approvalCard?.status === "pending") renderApprovalCard(result.approvalCard, targetRepo, result.threadId || result.task?.taskId);
    } else if (!activeTaskId) {
      activeChatThreadId = result.threadId || result.rootThreadId || result.taskId; if (result.rootThreadId) rootThreadId = result.rootThreadId; lastWorkTaskId = result.taskId; if (result.boundBranch) boundBranch = result.boundBranch; if (result.boundPr) boundPr = result.boundPr; if (result.branchState) boundBranchState = result.branchState; expanded = false;
      paint({ taskId: result.taskId, rootThreadId, repo: targetRepo, status: result.status, instruction: text, steps: result.steps, modelUsed: result.modelUsed, branch: result.ref && result.ref !== "main" ? result.ref : null, boundBranch: result.boundBranch || null, boundPr: result.boundPr || null, branchState: result.branchState || "none", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      syncThreadUrl(targetRepo, activeChatThreadId || result.taskId);
      followTask({ taskId: result.taskId, status: result.status, instruction: text, createdAt: new Date().toISOString() }, targetRepo);
    } else {
      if (typeof result.reply === "string" && result.reply.trim()) addMessage("assistant", result.reply, { at: messageAtFromResult(result, turnId) || undefined, turnId });
      if (result.approvalCard?.status === "pending") renderApprovalCard(result.approvalCard, targetRepo, result.threadId || result.task?.taskId || conversationId);
      if (currentTask?.taskId && currentTask?.repo) {
        try { const latest = await api.task(currentTask.taskId, currentTask.repo); if (isCurrent()) paint(latest); } catch {}
      }
    }
  } catch (error) {
    if (!isCurrent()) return;
    assistantStream.finish(); if (error?.code === "approval_pending" || error?.data?.error === "approval_pending") { showToast(error.message || "上一步还在等你批准，处理完卡片再发新消息。"); if (!input.value) input.value = text; return; }
    workSummary.refresh({ taskId: conversationId, repo: targetRepo, status: "FAILED", updatedAt: new Date().toISOString() });
    addMessage("assistant", error.message, { retryText: text, turnId });
  } finally {
    if (sendingEpoch === epoch) { sending = false; syncComposerMode(); }
  }
}
const sendQueue = createSendQueue({
  run: (text, explicitRepo, item) => runPrompt(text, explicitRepo, item),
  isBusy: () => sending, isLoading: () => conversationLoading,
  onLoading: () => showToast("对话还在加载，这条先留在输入框里，加载完再发。"),
  renderQueued: (item) => {
    const conversationId = activeChatThreadId || activeChatThread?.taskId || currentTask?.conversationThreadId || currentTask?.rootThreadId || rootThreadId;
    item.attachments = [...attachments]; attachments = []; renderAttachments();
    const mentions = item.attachments.filter((a) => a.kind === "mention" && !item.text.includes(a.path || a.name)).map((a) => "@" + (a.path || a.name)).join(" ");
    addMessage("user", mentions ? item.text + "\n" + mentions : item.text, { turnId: item.turnId, at: new Date().toISOString() }, conversationId ? { pendingCache: { threadId: conversationId, repo: item.explicitRepo || repo() } } : {});
    setQueuedStatus(item.turnId);
  },
});
const submitPrompt = (text, explicitRepo) => sendQueue.submit(text, explicitRepo);
bindComposerInputs({ form: $("#composer"), textarea: input, openContextBtn: $("#open-context"), onOpenContext: (t) => contextSheet.open(t), onSubmitText: (t) => submitPrompt(t) });
function enterRepoThread(text, target) { if (currentTask || activeChatThreadId || activeChatThread) { showChatView(); return submitPrompt(text, target); } clearConversation(); setRepo(target); activeChatThreadId = startNewConversation(target); rootThreadId = activeChatThreadId; showChatView(); return submitPrompt(text, target); }
bindComposerInputs({
  form: $("#home-composer"),
  textarea: homeInput,
  openContextBtn: $("#home-open-context"),
  onOpenContext: (tab) => contextSheet.open(tab),
  onSubmitText: (text) => {
    const target = homeView.getComposerRepo();
    if (target) return enterRepoThread(text, target);
    homeView.openComposerRepoSheet({
      onPicked: (picked) => { homeInput.value = ""; homeInput.style.height = "auto"; enterRepoThread(text, picked); },
    });
    return false;
  },
});
panel.querySelector(".progress-summary").addEventListener("click", (e) => {
  if (!e.target.closest("#cancel-task") && currentTask) { expanded = !expanded; renderProgress(panel, currentTask, expanded); }
});
$("#cancel-task").addEventListener("click", handleCancel);
$("#show-diff").addEventListener("click", handleShowDiff);
$("#close-diff")?.addEventListener("click", () => $("#diff-dialog")?.close());
approveCancelBtn.addEventListener("click", resetApproveArm);
approveBtn.addEventListener("click", async () => {
  if (!currentTask) return;
  if (userSettings.approvalMode === "confirm_each" && !confirmApproveArmed) {
    confirmApproveArmed = true; approveBtn.textContent = "确认批准";
    approveBtn.classList.add("armed"); approveCancelBtn.hidden = false; return;
  }
  await executeApprove();
});
deployBtn?.addEventListener("click", () => runTaskDeploy({ api, task: currentTask, deployBtn, addMessage, paint, isCurrent: epochGuard(), onTaskUpdated: (latest, opts) => workSummary.refresh(latest, opts) }));
const approvalMenus = createApprovalMenus({
  getMode: () => userSettings.approvalMode,
  getArmed: () => confirmApproveArmed,
  approveBtn,
  pairs: [[approvalModeBtn, approvalModeMenu], [homeApprovalBtn, homeApprovalMenu]],
  onSelectMode: (next) => { applySettings({ approvalMode: next }); resetApproveArm(); api.updateSettings({ approvalMode: next }).catch(() => {}); },
});
setInterval(() => {
  if (currentTask && !isTerminalStatus(currentTask.status)) renderProgress(panel, currentTask, expanded);
}, 1000);
applyAppearance();
renderIdleProgress(panel);
approvalMenus.sync();
syncTopbar();
const fixture = new URLSearchParams(location.search).get("fixture");
if (fixture) {
  renderFixtureView({
    fixture, setRepo, addMessage, paint, fileViewer, contextSheet, toolsSheet, settingsSheet, itemSheet, taskPanel: workSummary,
    showHomeView, showChatView, setExpanded: (v) => { expanded = v; }, menus,
    homeView,
    setAllowedRepos: (repos) => { allowedRepos = uniqueRepos(repos); githubApp = { status: "connected", installationSettingsUrl: "https://github.com/settings/installations/193439823", repositories: allowedRepos.map((fullName, index) => ({ id: String(index + 1), fullName, selected: true })) }; },
  });
  renderTopbarRepositories();
  if (fixture === "tools-sheet") toolsSheet.open("plugins");
} else {
  try {
    const session = await api.session();
    githubApp = session.githubApp || { status: "not_connected", repositories: [] };
    allowedRepos = uniqueRepos(session.allowedRepos);
    if (session.settings) applySettings(session.settings, session.configuredProviders);
    else if (session.configuredProviders) menus.setConfiguredProviders(session.configuredProviders);
    const email = session.user?.email || session.user?.id || "";
    for (const sEl of [$("#session-state"), $("#home-avatar")]) {
      if (!sEl) continue;
      sEl.textContent = email ? email.slice(0, 2).toUpperCase() : "已登"; sEl.title = email || "已登录";
      sEl.classList.add("signed-in"); sEl.removeAttribute("href");
    }
    const params = new URLSearchParams(location.search);
    const ghNoticeMap = { connected: ["githubStatusConnected", "info"], updated: ["githubStatusUpdated", "info"], denied: ["githubStatusDenied", "error"], error: ["githubStatusError", "error"] };
    const ghStatus = params.get("github_app") || ""; let ghNotice = null;
    if (Object.hasOwn(ghNoticeMap, ghStatus)) {
      const [key, tone] = ghNoticeMap[ghStatus]; ghNotice = { notice: t(key), noticeTone: tone };
      try { await refreshGitHubApp(); } catch { ghNotice = { notice: t("githubStatusRefreshFailed"), noticeTone: "error" }; }
      try { sessionStorage.removeItem("v2_github_return"); } catch {} history.replaceState({}, "", location.pathname);
    }
    const id = params.get("taskId") || params.get("thread") || "", repository = params.get("repo"), viewParam = params.get("view");
    if (repository) setRepo(repository);
    else if (userSettings.activeRepo && allowedRepos.includes(userSettings.activeRepo)) setRepo(userSettings.activeRepo);
    else if (!repo() && allowedRepos.length) setRepo(allowedRepos[0]);
    renderTopbarRepositories();
    const restoreId = id || storedConversationId(repo());
    if (ghNotice) { showHomeView(); toolsSheet.openRepositorySettings(ghNotice); }
    else if (restoreId && repo()) await loadTaskById(restoreId, repo());
    else if (viewParam === "chat") showChatView();
    else showHomeView();
  } catch { $("#session-state").textContent = "登录"; $("#home-avatar").textContent = "登录"; }
}
