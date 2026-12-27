import { api, clearStoredConversationId, closeAllConversationStreams, setStoredConversationId, startNewConversation, storedConversationId } from "./api.mjs"; import { cacheConversationMessage, syncConversationCache, readConversationCache } from "./conversation-cache.mjs";
import { t } from "./i18n.mjs";
import { showDiff } from "./diff.mjs";
import { isTerminalStatus, renderIdleProgress, renderProgress } from "./progress.mjs";
import { createContextSheet } from "./context-sheet.mjs";
import { createHomeView, bindComposerInputs } from "./home.mjs";
import { shortRepoName, uniqueRepos } from "./icons.mjs";
import { createToolsSheet } from "./tools-sheet.mjs";
import { createItemSheet } from "./item-sheet.mjs";
import { createSettingsSheet } from "./settings-sheet.mjs";
import { createWelcomeElement, createMessageElement } from "./messages.mjs";
import { createMenuControllers, createApprovalMenus, normalizeMode } from "./menus.mjs";
import { createFileViewer } from "./file-viewer.mjs";
import { renderFixtureView } from "./fixture.mjs";
import { createWorkSummary, createAssistantStream, enhanceAssistantMessage } from "./task-panel.mjs";
import { createApprovalCardElement, resolveApprovalCardElement } from "./approval-card.mjs";
function renderApprovalCard(card, targetRepo, taskId) { const conv = $("#conversation"); if (!conv || !card) return; const el = createApprovalCardElement({ card, onDecision: async ({ approvalCard, decision, cardEl, badgeEl, actionsEl }) => { const res = await api.approvalDecision(taskId, targetRepo, { actionId: approvalCard.actionId, decision }); resolveApprovalCardElement(cardEl, badgeEl, actionsEl, res.decision === "approve" ? "approved" : "rejected"); if (res.boundPrCleared || res.boundPr?.state === "closed") { boundPr = null; if (currentTask?.pr) currentTask.pr = null; } else if (res.boundPr) boundPr = res.boundPr; if (res.task) { activeChatThread = res.task; if (res.hasEvents || res.commandExecution) workSummary.track(res.task, { resubscribe: true }); } syncThreadBindingBar(); if (res.reply) addMessage("assistant", res.reply, { modelUsed: res.modelUsed }); } }); conv.append(el); conv.scrollTop = conv.scrollHeight; }
function mergeConversationMessages(rootMessages, taskMessages) { const merged = new Map(); for (const message of [...(Array.isArray(rootMessages) ? rootMessages : []), ...(Array.isArray(taskMessages) ? taskMessages : [])]) if (message && typeof message.content === "string") merged.set([message.role, message.content, message.at || ""].join("\\u0000"), message); return [...merged.values()].sort((a, b) => (Date.parse(a.at || "") || 0) - (Date.parse(b.at || "") || 0)); }
import { isChatThread, syncThreadUrl, restoreTaskThread, notifyTaskTransition, runTaskCancel, runShowDiff, runTaskApprove, runTaskDeploy, runAuditRecover, renderConversationLoadError, showToast } from "./task-actions.mjs";
const $ = (s) => document.querySelector(s);
const homeViewEl = $("#home-view"); const chatViewEl = $("#chat-view"); const panel = $("#progress-panel"); const input = $("#message"); const sendBtn = $("#send"); const approveBtn = $("#approve-task"); const approveCancelBtn = $("#approve-cancel"); const deployBtn = $("#deploy-task"); const approvalModeBtn = $("#approval-mode-btn"); const approvalModeMenu = $("#approval-mode-menu"); const homeApprovalBtn = $("#home-approval-mode-btn"); const homeApprovalMenu = $("#home-approval-mode-menu"); const attachmentChipsEl = $("#attachment-chips"); const homeAttachmentChipsEl = $("#home-attachment-chips"); const homeInput = $("#home-message"); const homeSendBtn = $("#home-send"); const topbarTitleEl = $("#topbar-title"); const topbarDotEl = $("#topbar-dot");
let currentTask = null;
let activeChatThreadId = null;
let activeChatThread = null, rootThreadId = null, lastWorkTaskId = null, boundBranch = "", boundPr = null, boundBranchState = "none";
const getActiveThread = () => currentTask || activeChatThread;
let lastDiffData = null;
let sending = false;
let conversationLoading = false;
let expanded = false;
let loadSeq = 0;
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
  providerOrder: [],
  defaultProvider: "",
  defaultModel: "",
  rotateKeysOn429: true,
  activeRepo: "",
};
const notifiedStates = new Set(); function repo() { return $("#repo").value.trim(); }
function setRepo(next) { $("#repo").value = next || ""; syncTopbar(); } function renderTopbarRepositories() {
  menus["renderTopbarRepos"]();
  const list = $("#topbar-repo-list"), all = document.createElement("button");
  all.type = "button"; all.className = "popover-item" + (!repo() ? " active" : ""); all.textContent = t("allRepositories");
  all.addEventListener("click", () => { setRepo(""); $("#topbar-menu").hidden = true; $("#topbar-title-btn").setAttribute("aria-expanded", "false"); renderTopbarRepositories(); homeView?.refresh?.(); });
  list?.prepend(all);
}
async function refreshGitHubApp() { githubApp = await api.githubApp(); allowedRepos = uniqueRepos((githubApp.repositories || []).filter((item) => item.selected).map((item) => item.fullName)); if (repo() && !allowedRepos.includes(repo())) setRepo(allowedRepos[0] || ""); renderTopbarRepositories(); homeView?.renderGroups?.(); return githubApp; }
async function startGitHubApp() { try { const result = await api.startGitHubAppConnection(); if (!result.authorizeUrl) throw new Error("missing_authorize_url"); location.assign(result.authorizeUrl); } catch { showToast(t("connectFailed")); } }
function showHomeView(opts = {}) { homeViewEl.hidden = false; chatViewEl.hidden = true; if (!opts.skipRefresh) homeView.refresh(); }
function showChatView() { homeViewEl.hidden = true; chatViewEl.hidden = false; } function syncTopbar() {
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
  attachments.push(item); renderAttachments();
  input.focus();
}
function syncThreadBindingBar() {
  const bar = $("#thread-binding-bar"); if (!bar) return;
  const br = boundBranch || currentTask?.branch || currentTask?.inheritBranch || ""; const pr = boundPr || currentTask?.pr || currentTask?.inheritPr || null;
  if (!br && !pr?.number) { bar.hidden = true; bar.replaceChildren(); return; }
  bar.hidden = false; bar.replaceChildren();
  const prClosed = pr?.state === "closed" && !pr?.merged; const prOpen = Boolean(pr?.number && !prClosed && (pr.state === "open" || pr.merged === false || currentTask?.status === "AWAITING_APPROVAL"));
  const isPrMerged = !prOpen && Boolean(pr?.state === "merged" || pr?.merged || (currentTask?.status === "DELIVERED" && currentTask?.mergeSha) || (!pr?.number && boundBranchState === "merged_main")); const stateLabel = isPrMerged ? "已合并" : (pr?.number ? "等待审批" : "进行中");
  if (!br && (!pr?.number || prClosed)) { bar.hidden = true; bar.replaceChildren(); return; }
  if (br) { const b = document.createElement("span"); b.className = "thread-binding-chip"; b.textContent = br; bar.append(b); }
  if (pr?.number && !prClosed) {
    const a = document.createElement(pr.url ? "a" : "span");
    a.className = "thread-binding-chip thread-binding-pr" + (isPrMerged ? " merged" : "");
    a.textContent = "PR #" + pr.number + " · " + stateLabel;
    if (pr.url) { a.href = pr.url; a.target = "_blank"; a.rel = "noopener noreferrer"; }
    bar.append(a);
  }
}
function syncComposerMode() {
  const active = currentTask && !isTerminalStatus(currentTask.status) && currentTask.status !== "AWAITING_APPROVAL"; input.placeholder = active ? "补充或纠偏" : "任何事都可以提问";
}
function resetApproveArm() { confirmApproveArmed = false; approveBtn.textContent = userSettings.approvalMode === "pr_only" ? "批准并合并" : "批准此 PR"; approveBtn.classList.remove("armed"); approveCancelBtn.hidden = true; }
const fileViewer = createFileViewer({ api, getRepo: repo, getTask: () => currentTask });
const menus = createMenuControllers({ getAllowedRepos: () => allowedRepos, getRepo: repo, onSelectRepo: (next) => setRepo(next), onSelectModel: (m) => { selectedModel = m; }, onOpenHistory: () => contextSheet.open("history"), onClearChat: clearConversation });
const safeModelLabel = (value) => /^ep-/i.test(String(value || "").trim()) ? "火山模型（接口未返回名称）" : String(value || "").trim().split("/").filter(Boolean).pop();
const safeMessageMeta = (meta) => { if (!meta?.modelUsed?.model) return meta; const used = meta.modelUsed, label = safeModelLabel, rot = used.rotation, realRot = rot?.from && rot?.to && label(rot.from) !== label(rot.to), model = realRot ? label(rot.from) + " → " + label(rot.to) + " · " + String(rot.reason || "上游不可用") : label(used.model); return { ...meta, modelUsed: { ...used, model, ...(realRot ? {} : { rotation: undefined }) } }; };
function addMessage(role, text, meta = {}) {
  const conv = $("#conversation");
  $("#welcome")?.remove();
  if (role === "user") lastUserPrompt = String(text ?? "");
  const el = createMessageElement({ role, text, meta: safeMessageMeta(meta), fallbackPrompt: lastUserPrompt,
    onRetry: (promptText) => {
      if (sending) return;
      if (currentTask && (isTerminalStatus(currentTask.status) || currentTask.status === "AWAITING_APPROVAL")) {
        currentTask = null;
      }
      input.value = promptText;
      $("#composer").requestSubmit();
    },
    onOpenDiffFile: (file, allFiles) => {
      const diffPayload = lastDiffData?.diff?.length
        ? lastDiffData
        : { branch: currentTask?.branch || "main", headSha: currentTask?.headSha || "", diff: allFiles };
      fileViewer.openReview(diffPayload, { focusPath: file.path, mode: "diff" });
    },
    onOpenFilePath: (filePath) => {
      const inDiff = lastDiffData?.diff?.some((f) => f.path === filePath);
      if (inDiff) fileViewer.openReview(lastDiffData, { focusPath: filePath, mode: "diff" });
      else fileViewer.openFileTab(filePath, "full");
    },
    knownRepos: allowedRepos,
    repo: repo(),
    prStatuses: currentTask?.pr?.number ? { [currentTask.pr.number]: (currentTask.pr.state === "closed" && !currentTask.pr.merged) ? "closed" : (currentTask.pr.state === "open" || currentTask.pr.merged === false || currentTask.status === "AWAITING_APPROVAL") ? "awaiting" : (currentTask.status === "DELIVERED" && (currentTask.mergeSha || currentTask.pr.merged)) ? "merged" : currentTask.status === "CANCELLED" ? "closed" : "awaiting" } : {},
  });
  conv.append(el); if (!cacheConversationMessage({ id: activeChatThreadId || activeChatThread?.taskId || currentTask?.conversationThreadId || currentTask?.taskId, repo: repo(), message: { role, content: String(text ?? ""), at: meta.at || new Date().toISOString(), turnId: meta.turnId, meta } })) showToast("本地消息缓存失败；当前消息仅在页面内可见，请勿刷新或关闭页面。");
  conv.scrollTop = conv.scrollHeight;
  return el;
}
function notifyTransition(task) {
  notifyTaskTransition({
    task,
    notifiedStates,
    addMessage,
    api,
    onDiffReady: (d) => { lastDiffData = d; },
  });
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
  renderProgress(panel, task, expanded, { api, onRecoverAudit: (btn) => runAuditRecover({ api, task: currentTask, addMessage, paint, btn }) });
  if (task.rootThreadId) rootThreadId = task.rootThreadId; if (task.taskId) lastWorkTaskId = task.taskId; if (task.branch || task.boundBranch || task.inheritBranch) boundBranch = task.branch || task.boundBranch || task.inheritBranch; if (task.pr?.number || task.boundPr?.number || task.inheritPr?.number) boundPr = task.pr?.number ? task.pr : (task.boundPr?.number ? task.boundPr : task.inheritPr); if (task.branchState) boundBranchState = task.branchState; syncComposerMode(); syncTopbar(); syncThreadBindingBar();
  if (!selectedModel.provider && task.modelUsed?.model) menus.renderModelLabel(task.modelUsed);
  if (notify) notifyTransition(task);
}
function clearConversation() {
  assistantStream.finish({ keepSummary: false }); closeAllConversationStreams(); workSummary.closeAll();
  currentTask = null;
  activeChatThreadId = null; activeChatThread = null; rootThreadId = null; lastWorkTaskId = null; boundBranch = ""; boundPr = null; boundBranchState = "none"; lastDiffData = null; expanded = false; confirmApproveArmed = false; attachments = []; renderAttachments();
  $("#conversation").replaceChildren(createWelcomeElement()); renderIdleProgress(panel); syncComposerMode(); syncTopbar(); syncThreadBindingBar(); syncThreadUrl(repo(), "");
}
function followTask(task, targetRepo) { workSummary.track({ ...task, repo: targetRepo }); }
async function loadTaskById(id, targetRepo, { markRead = false } = {}) {
  const seq = ++loadSeq;
  activeChatThreadId = id;
  activeChatThread = null; currentTask = null; rootThreadId = id; lastWorkTaskId = null;
  boundBranch = ""; boundPr = null; boundBranchState = "none"; lastDiffData = null; expanded = false;
  conversationLoading = true;
  showChatView();
  setRepo(targetRepo);
  assistantStream.finish({ keepSummary: false }); closeAllConversationStreams(); workSummary.closeAll();
  const cachedAtOpen = readConversationCache(id, targetRepo); const conv = $("#conversation");
  conv.replaceChildren();
  if (cachedAtOpen?.msgs?.length) {
    for (const msg of cachedAtOpen.msgs) addMessage(msg.role, msg.content ?? msg.text ?? "", { ...(msg.meta || {}), modelUsed: msg.modelUsed || msg.meta?.modelUsed, at: msg.at });
  } else {
    const skeleton = document.createElement("div"); skeleton.className = "conversation-loading"; skeleton.setAttribute("role", "status"); skeleton.textContent = "正在加载对话…"; conv.append(skeleton);
  } renderIdleProgress(panel); syncComposerMode(); syncTopbar(); syncThreadBindingBar(); syncThreadUrl(targetRepo, id);
  let task, conversationThreadId = id;
  try {
    task = await api.task(id, targetRepo);
    conversationThreadId = task.conversationThreadId || task.taskId;
    const rootThread = conversationThreadId !== task.taskId ? await api.task(conversationThreadId, targetRepo) : (task.latestTaskId ? task : null);
    if (rootThread) {
      let latest = rootThread;
      if (rootThread.latestTaskId && rootThread.latestTaskId !== rootThread.taskId) {
        try { latest = await api.task(rootThread.latestTaskId, targetRepo); } catch { latest = rootThread; }
      }
      task = { ...latest, conversationThreadId, messages: mergeConversationMessages(rootThread.messages, latest.messages) };
    }
  } catch (error) {
    if (seq !== loadSeq) return;
    conversationLoading = false;
    if (error?.status === 404) { const cached = readConversationCache(id, targetRepo); if (cached?.msgs?.length) { currentTask = null; activeChatThreadId = id; activeChatThread = { taskId: id, repo: targetRepo, status: "CHAT", threadType: "chat", messages: cached.msgs }; rootThreadId = id; $("#conversation").replaceChildren(); renderIdleProgress(panel); for (const msg of cached.msgs) addMessage(msg.role, msg.content ?? msg.text ?? "", { ...(msg.meta || {}), modelUsed: msg.modelUsed || msg.meta?.modelUsed, at: msg.at }); showToast("服务端记录未找到，已恢复本地缓存；本地消息尚未同步。"); syncThreadUrl(targetRepo, id); syncComposerMode(); return; } }
    renderConversationLoadError(error, { targetRepo, clearStoredConversationId, reset: () => { currentTask = null; activeChatThread = null; activeChatThreadId = null; syncThreadUrl(targetRepo, ""); }, showHomeView, refreshHome: () => homeView.refresh(), showToast, addMessage, conversation: $("#conversation"), retry: () => loadTaskById(id, targetRepo, { markRead }) });
    return;
  }
  if (seq !== loadSeq || activeChatThreadId !== id) return;   if (markRead && task.unread) {
    task.unread = false;
    homeView.patchTaskCache?.(id, { unread: false });
    await api.updateTask(id, targetRepo, { unread: false }).catch(() => {});
  }
  if (seq !== loadSeq || activeChatThreadId !== id) return;   conversationLoading = false;
  if (!syncConversationCache({ id: conversationThreadId, repo: targetRepo, messages: task.messages || [] })) showToast("本地消息缓存同步失败；服务端记录仍为准。"); currentTask = null; activeChatThread = null; lastDiffData = null;
  $("#conversation").replaceChildren();
  if (isChatThread(task)) {
    activeChatThreadId = conversationThreadId; activeChatThread = task; rootThreadId = task.rootThreadId || conversationThreadId; lastWorkTaskId = task.lastWorkTaskId || task.parentTaskId || null; boundBranch = task.boundBranch || task.inheritBranch || ""; boundPr = task.boundPr || task.inheritPr || null; boundBranchState = task.branchState || "none"; expanded = false;
    renderIdleProgress(panel); syncComposerMode(); syncTopbar(); syncThreadBindingBar();
    if (!selectedModel.provider && task.modelUsed?.model) menus.renderModelLabel(task.modelUsed);
    restoreTaskThread({ task, notifiedStates, addMessage, api });
    if (task.pendingAction?.approvalCard?.status === "pending") renderApprovalCard(task.pendingAction.approvalCard, targetRepo, task.taskId);
    setStoredConversationId(targetRepo, conversationThreadId); syncThreadUrl(targetRepo, conversationThreadId);
    return;
  }
  activeChatThreadId = conversationThreadId;
  activeChatThread = null;
  expanded = true;
  paint(task, { notify: false });
  restoreTaskThread({ task, notifiedStates, addMessage, api, onDiffReady: (d) => { lastDiffData = d; } }); syncThreadUrl(targetRepo, activeChatThreadId || conversationThreadId);
  followTask(task, targetRepo);
}
const handleCancel = () => runTaskCancel({ api, task: currentTask, addMessage, paint });
const handleShowDiff = () => runShowDiff({ api, task: currentTask, addMessage, fileViewer });
const executeApprove = () => runTaskApprove({ api, task: currentTask, approveBtn, approveCancelBtn, resetApproveArm, notifiedStates, addMessage, paint, onTaskUpdated: (latest, opts) => workSummary.refresh(latest, opts) });
const contextSheet = createContextSheet({
  api,
  getRepo: repo,
  getAllowedRepos: () => allowedRepos,
  onChangeRepo: (next) => { setRepo(next); renderTopbarRepositories(); },
  onAddAttachment: addAttachment,
  onSelectTask: (item) => loadTaskById(item.taskId, item.repo || repo(), { markRead: true }),
  onShowDiff: handleShowDiff,
  onCancelTask: handleCancel,
  onClearChat: () => { startNewConversation(repo()); clearConversation(); },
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
  onDeleted: (item) => { homeView.removeTaskCache(item.taskId); if (currentTask?.taskId === item.taskId || activeChatThread?.taskId === item.taskId) { clearStoredConversationId(item.repo || repo()); currentTask = null; activeChatThread = null; showHomeView({ skipRefresh: true }); } },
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
  onNewChat: () => { clearConversation(); activeChatThreadId = startNewConversation(repo()); rootThreadId = activeChatThreadId; showChatView(); input.focus(); },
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
const workSummary = createWorkSummary({ api, getRepo: repo, onListChanged: () => homeView.refresh(), onTaskEvent: (taskId, taskRepo, event) => { const isActive = taskId === activeChatThreadId || taskId === activeChatThread?.taskId || taskId === currentTask?.conversationThreadId; if (isActive && workSummary.hasWork(taskId)) assistantStream.attachSummary(assistantStream.getSummaryHost() || workSummary.createHost(taskId)); if (currentTask?.taskId === taskId) api.task(taskId, taskRepo).then((task) => { if (currentTask?.taskId === taskId) paint(task, { notify: true }); }).catch(() => {}); } });
$("#chat-more-btn")?.addEventListener("click", () => {
  const thread = getActiveThread();
  if (thread) itemSheet.open(thread);
  else showToast("当前暂无可操作的对话记录");
});
$("#chat-tools-btn").addEventListener("click", () => toolsSheet.open("main"));
$("#nav-back").addEventListener("click", () => { clearStoredConversationId(activeChatThread?.repo || repo()); clearStoredConversationId(repo()); showHomeView(); });
async function submitPrompt(text, explicitRepo) {
  if (sending || conversationLoading || !text) return;
  const targetRepo = explicitRepo || repo() || allowedRepos[0] || ""; const activeRepo = currentTask?.repo || activeChatThread?.repo || "";
  if (activeRepo && targetRepo && activeRepo !== targetRepo) clearConversation();
  if (targetRepo && targetRepo !== repo()) setRepo(targetRepo);
  const activeTaskId = currentTask && !isTerminalStatus(currentTask.status) && currentTask.status !== "AWAITING_APPROVAL"
    ? currentTask.taskId : null;
  const sentAttachments = [...attachments]; attachments = []; renderAttachments();
  const mentions = sentAttachments.filter((a) => a.kind === "mention" && !text.includes(a.path || a.name))
    .map((a) => "@" + (a.path || a.name)).join(" ");
  const conversationId = activeChatThreadId || activeChatThread?.taskId || currentTask?.conversationThreadId || currentTask?.rootThreadId || rootThreadId; if (!conversationId) { showToast("当前没有已打开的有效对话，请先从对话列表打开或新建一条。"); return; } const turnId = crypto.randomUUID(); addMessage("user", mentions ? text + "\n" + mentions : text, { turnId });
  sending = true; sendBtn.disabled = true; if (homeSendBtn) homeSendBtn.disabled = true;
  try {
    assistantStream.begin(turnId);
    const chatRequest = api.chat(text, targetRepo, activeTaskId, {
      turnId,
      threadId: conversationId,
      conversationId,
      rootThreadId: rootThreadId || conversationId,
      parentTaskId: activeTaskId || lastWorkTaskId || undefined,
      ref: boundBranch || currentTask?.branch || undefined,
      preferredProvider: selectedModel.provider || undefined, preferredModel: selectedModel.model || undefined,
      approvalMode: userSettings.approvalMode, attachments: sentAttachments,
      onRequestStart: () => { const startedAt = Date.now(); workSummary.resetTurn(conversationId, { turnId, startedAt }); workSummary.track({ taskId: conversationId, repo: targetRepo, status: "RUNNING", lastTurnStatus: "running", turnId, createdAt: new Date(startedAt).toISOString(), instruction: text }, { subscribe: false }); },
      onStreamEvent: (event) => { if (activeChatThreadId !== conversationId) return; const accepted = workSummary.event(conversationId, event); if (!accepted) return; if (event?.type === "assistant.delta") assistantStream.applyDelta(event.data); if (workSummary.hasWork(conversationId)) assistantStream.attachSummary(assistantStream.getSummaryHost() || workSummary.createHost(conversationId)); },
    });
    const result = await chatRequest;
    if (activeChatThreadId !== conversationId) return;
    const liveSummaryHost = assistantStream.finish({ keepSummary: false });
    void liveSummaryHost;
    if (result.task) workSummary.refresh({ ...result.task, lastTurnStatus: result.task.lastTurnStatus || "complete" });
    if (activeTaskId && ["running_chat", "running_clarify", "running_correction", "running_cancelled", "running_new_task"].includes(result.kind)) {
      if (result.kind === "running_new_task" && result.spawnedTask?.taskId) workSummary.track({ taskId: result.spawnedTask.taskId, repo: targetRepo, status: result.spawnedTask.status || "CONTEXT_BOUND", instruction: text });
      if (typeof result.reply === "string" && result.reply.trim()) addMessage("assistant", result.reply);
      if (result.task) paint(result.task);
      else if (currentTask?.taskId && currentTask?.repo) {
        try { paint(await api.task(currentTask.taskId, currentTask.repo)); } catch {}
      }
    } else if (result.kind === "chat" || result.kind === "clarify") {
      if (result.toolCache?.status === "hit") showToast("GitHub 工具清单：缓存命中（10 分钟内未重新拉取）");
      if (result.rootThreadId) rootThreadId = result.rootThreadId;
      if (result.lastWorkTaskId) lastWorkTaskId = result.lastWorkTaskId;
      if (result.boundBranch) boundBranch = result.boundBranch;
      if (result.boundPrCleared || result.boundPr?.state === "closed") { boundPr = null; if (currentTask?.pr) currentTask.pr = null; } else if (result.boundPr) boundPr = result.boundPr;
      if (result.branchState) boundBranchState = result.branchState;
      if (result.threadId) { if (result.threadId !== conversationId) throw Object.assign(new Error("服务器返回了不同的对话标识，原对话已保留。"), { code: "conversation_id_conflict", status: 409 }); activeChatThreadId = conversationId; activeChatThread = result.task || { taskId: conversationId, repo: targetRepo, status: "CHAT", threadType: "chat", instruction: text, messages: [{ role: "user", content: text }, { role: "assistant", content: result.reply || "" }], updatedAt: new Date().toISOString() }; syncThreadUrl(targetRepo, conversationId); }
      const isTaskTurn = Boolean(result.routeLane === "task" || result.hasToolCalls || result.commandExecution || result.toolCalls?.length || workSummary.hasWork(conversationId));
      if (isTaskTurn && result.task) workSummary.refresh({ ...result.task, lastTurnStatus: "complete" });
      syncThreadBindingBar();
      renderIdleProgress(panel);
      if (!selectedModel.provider && result.modelUsed?.model) menus.renderModelLabel(result.modelUsed);
      const msgEl = enhanceAssistantMessage(addMessage("assistant", result.reply || result.question || "", { modelUsed: result.modelUsed, retryText: text, turnId }), result.generatedFiles);
      if (isTaskTurn && workSummary.hasWork(conversationId)) { const host = workSummary.createHost(conversationId); msgEl.querySelector?.(".msg-body")?.before?.(host); }
      if (result.approvalCard?.status === "pending") renderApprovalCard(result.approvalCard, targetRepo, result.threadId || result.task?.taskId);
    } else if (!activeTaskId) {
      activeChatThreadId = result.threadId || result.rootThreadId || result.taskId; if (result.rootThreadId) rootThreadId = result.rootThreadId; lastWorkTaskId = result.taskId; if (result.boundBranch) boundBranch = result.boundBranch; if (result.boundPr) boundPr = result.boundPr; if (result.branchState) boundBranchState = result.branchState; expanded = false;
      paint({ taskId: result.taskId, rootThreadId, repo: targetRepo, status: result.status, instruction: text, steps: result.steps, modelUsed: result.modelUsed, branch: result.ref && result.ref !== "main" ? result.ref : null, boundBranch: result.boundBranch || null, boundPr: result.boundPr || null, branchState: result.branchState || "none", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      syncThreadUrl(targetRepo, activeChatThreadId || result.taskId);
      followTask({ taskId: result.taskId, status: result.status, instruction: text, createdAt: new Date().toISOString() }, targetRepo);
    } else {
      if (typeof result.reply === "string" && result.reply.trim()) addMessage("assistant", result.reply);
      if (currentTask?.taskId && currentTask?.repo) {
        try { paint(await api.task(currentTask.taskId, currentTask.repo)); } catch {}
      }
    }
  } catch (error) {
    assistantStream.finish();
    if (activeChatThreadId !== conversationId) return;
    workSummary.refresh({ taskId: conversationId, repo: targetRepo, status: "FAILED", updatedAt: new Date().toISOString() });
    addMessage("assistant", "请求失败：" + error.message, { retryText: text, turnId });
  } finally { sending = false; sendBtn.disabled = false; if (homeSendBtn) homeSendBtn.disabled = false; syncComposerMode(); }
}
bindComposerInputs({ form: $("#composer"), textarea: input, openContextBtn: $("#open-context"), onOpenContext: (t) => contextSheet.open(t), onSubmitText: (t) => submitPrompt(t) });
function enterRepoThread(text, target) { if (currentTask || activeChatThreadId || activeChatThread) { showChatView(); submitPrompt(text, target); return; } clearConversation(); activeChatThreadId = startNewConversation(target); rootThreadId = activeChatThreadId; setRepo(target); showChatView(); submitPrompt(text, target); }
bindComposerInputs({
  form: $("#home-composer"),
  textarea: homeInput,
  openContextBtn: $("#home-open-context"),
  onOpenContext: (tab) => contextSheet.open(tab),
  onSubmitText: (text) => {
    if (sending) return false;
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
deployBtn?.addEventListener("click", () => runTaskDeploy({ api, task: currentTask, deployBtn, addMessage, paint, onTaskUpdated: (latest, opts) => workSummary.refresh(latest, opts) }));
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