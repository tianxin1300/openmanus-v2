import { api } from "./api.mjs";
import { renderIdleProgress, renderProgress, isTerminalStatus } from "./progress.mjs";
import { showDiff } from "./diff.mjs";
import { notifyTaskTransition, runTaskCancel, runShowDiff, runTaskApprove } from "./task-actions.mjs";
import { createContextSheet } from "./context-sheet.mjs";
import { createToolsSheet } from "./tools-sheet.mjs";
import { createItemSheet } from "./item-sheet.mjs";
import { createHomeView } from "./home.mjs";
import { createSettingsSheet } from "./settings-sheet.mjs";
import { createMessageElement, createWelcomeElement } from "./messages.mjs";
import { createMenuControllers } from "./menus.mjs";
import { renderFixtureView } from "./fixture.mjs";

const $ = (selector) => document.querySelector(selector);
const homeShell = $("#home-view");
const chatShell = $("#chat-view");
const panel = $("#progress-panel");
const input = $("#message");
const sendBtn = $("#send");
const approveBtn = $("#approve-task");
const approveCancelBtn = $("#approve-cancel");
const deployBtn = $("#deploy-task");
const topbarDot = $("#topbar-dot");
const topbarTitle = $("#topbar-title");
const approvalModeBtn = $("#approval-mode-btn");
const approvalModeText = $("#approval-mode-text");
const attachmentChipsEl = $("#attachment-chips");

let currentTask = null;
let pollController = null;
let sending = false;
let expanded = false;
let confirmApproveArmed = false;
let allowedRepos = [];
let attachments = [];
let selectedModel = { provider: "", model: "" };
let approvalMode = localStorage.getItem("v2_approval_mode") === "direct_approve" ? "direct_approve" : "confirm_each";
let showArchived = localStorage.getItem("v2_show_archived") === "1";
let lastUserPrompt = "";
const notifiedStates = new Set();

function repo() { return $("#repo").value.trim(); }

function setRepo(nextRepo) {
  $("#repo").value = nextRepo;
  if (nextRepo) {
    const params = new URLSearchParams(location.search);
    params.set("repo", nextRepo);
    history.replaceState(null, "", "?" + params);
  }
  syncTopbar();
}

function showChatView() {
  homeShell.hidden = true;
  chatShell.hidden = false;
}

function showHomeView() {
  pollController?.abort();
  chatShell.hidden = true;
  homeShell.hidden = false;
  const params = new URLSearchParams(location.search);
  params.delete("taskId");
  history.replaceState(null, "", params.toString() ? "?" + params : location.pathname);
  homeView.refresh();
}

function syncTopbar() {
  if (topbarDot) topbarDot.dataset.state = panel.dataset.state || "idle";
  if (topbarTitle) {
    const rawTitle = currentTask?.customTitle || currentTask?.instruction || repo() || "OpenManus V2";
    topbarTitle.textContent = rawTitle.slice(0, 22) + (rawTitle.length > 22 ? "…" : "");
  }
}

function syncApprovalModeUi() {
  approvalModeBtn.dataset.mode = approvalMode;
  approvalModeText.textContent = approvalMode === "direct_approve" ? "直批" : "确认";
  approvalModeBtn.title = approvalMode === "direct_approve"
    ? "审批模式：点击批准后直接合并 PR"
    : "审批模式：批准前逐项二次确认";
  if (!confirmApproveArmed && approveBtn) {
    approveBtn.textContent = approvalMode === "direct_approve" ? "批准并合并" : "批准此 PR";
  }
}

function renderAttachments() {
  attachmentChipsEl.replaceChildren();
  attachmentChipsEl.hidden = attachments.length === 0;
  attachments.forEach((att, idx) => {
    const chip = document.createElement("span");
    chip.className = "att-chip";
    const text = document.createElement("span");
    const prefix = att.kind === "mention" ? "@" : att.kind === "folder" ? "📁 " : "📄 ";
    text.textContent = prefix + (att.path || att.name);
    const rm = document.createElement("button");
    rm.type = "button";
    rm.setAttribute("aria-label", "移除");
    rm.textContent = "×";
    rm.addEventListener("click", () => { attachments.splice(idx, 1); renderAttachments(); });
    chip.append(text, rm);
    attachmentChipsEl.append(chip);
  });
}

function addAttachment(item) {
  if (!item) return;
  const key = (item.kind || "") + ":" + (item.path || item.name);
  if (attachments.some((a) => (a.kind || "") + ":" + (a.path || a.name) === key)) return;
  if (attachments.length >= 8) return addMessage("assistant", "单次最多附加 8 项上下文。");
  attachments.push(item);
  renderAttachments();
  input.focus();
}

function syncComposerMode() {
  const active = currentTask && !isTerminalStatus(currentTask.status);
  input.placeholder = active
    ? "任务执行中：输入补充或纠偏指令…"
    : "任何事都可以提问，@ 来提及，或 / 以获取行动";
}

function resetApproveArm() {
  confirmApproveArmed = false;
  approveBtn.textContent = approvalMode === "direct_approve" ? "批准并合并" : "批准此 PR";
  approveBtn.classList.remove("armed");
  approveCancelBtn.hidden = true;
}

const menus = createMenuControllers({
  getAllowedRepos: () => allowedRepos,
  getRepo: repo,
  onSelectRepo: (next) => setRepo(next),
  onSelectModel: (m) => { selectedModel = m; },
  onOpenHistory: () => contextSheet.open("history"),
  onClearChat: clearConversation,
});

function addMessage(role, text, meta = {}) {
  const conv = $("#conversation");
  $("#welcome")?.remove();
  if (role === "user") lastUserPrompt = String(text ?? "");
  const el = createMessageElement({
    role,
    text,
    meta,
    fallbackPrompt: lastUserPrompt,
    onRetry: (promptText) => {
      if (sending) return;
      if (currentTask && isTerminalStatus(currentTask.status)) currentTask = null;
      input.value = promptText;
      $("#composer").requestSubmit();
    },
  });
  conv.append(el);
  conv.scrollTop = conv.scrollHeight;
  return el;
}

function notifyTransition(task) {
  notifyTaskTransition({ task, notifiedStates, addMessage });
}

function paint(task, { notify = false } = {}) {
  const prevStatus = currentTask?.status;
  currentTask = task;
  if (task.status === "AWAITING_APPROVAL" && prevStatus !== "AWAITING_APPROVAL") expanded = true;
  if (task.status === "FAILED" && prevStatus !== "FAILED") expanded = true;
  if (task.status !== "AWAITING_APPROVAL" && confirmApproveArmed) resetApproveArm();
  renderProgress(panel, task, expanded);
  syncComposerMode();
  syncTopbar();
  if (!selectedModel.provider && task.modelUsed?.model) menus.renderModelLabel(task.modelUsed);
  if (notify) notifyTransition(task);
}

function clearConversation() {
  pollController?.abort();
  currentTask = null;
  expanded = false;
  confirmApproveArmed = false;
  attachments = [];
  renderAttachments();
  $("#conversation").replaceChildren(createWelcomeElement());
  renderIdleProgress(panel);
  syncComposerMode();
  syncTopbar();
  const params = new URLSearchParams(location.search);
  params.delete("taskId");
  history.replaceState(null, "", params.toString() ? "?" + params : location.pathname);
}

async function poll(taskId, targetRepo) {
  pollController?.abort();
  const ctrl = new AbortController();
  pollController = ctrl;
  while (!ctrl.signal.aborted) {
    try {
      const task = await api.task(taskId, targetRepo);
      if (ctrl.signal.aborted) return;
      paint(task, { notify: true });
      if (isTerminalStatus(task.status)) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
}

async function loadTaskById(id, targetRepo, { markRead = false } = {}) {
  showChatView();
  setRepo(targetRepo);
  const task = await api.task(id, targetRepo);
  if (markRead && task.unread) {
    api.updateTask(id, targetRepo, { unread: false }).catch(() => {});
    task.unread = false;
  }
  expanded = true;
  pollController?.abort();
  currentTask = null;
  $("#conversation").replaceChildren();
  if (task.instruction) addMessage("user", task.instruction, { at: task.createdAt });
  paint(task, { notify: false });
  const params = new URLSearchParams(location.search);
  params.set("repo", targetRepo);
  params.set("taskId", id);
  history.replaceState(null, "", "?" + params);
  if (!isTerminalStatus(task.status)) poll(id, targetRepo);
  else notifyTransition(task);
}

function handleCancel() {
  return runTaskCancel({ api, task: currentTask, pollController, addMessage, paint });
}
function handleShowDiff() {
  return runShowDiff({ api, task: currentTask, addMessage });
}
function executeApprove() {
  return runTaskApprove({ api, task: currentTask, approveBtn, approveCancelBtn, resetApproveArm, notifiedStates, addMessage, paint });
}

const contextSheet = createContextSheet({
  api,
  getRepo: repo,
  getAllowedRepos: () => allowedRepos,
  onChangeRepo: (next) => { setRepo(next); menus.renderTopbarRepos(); },
  onAddAttachment: addAttachment,
  onSelectTask: (item) => loadTaskById(item.taskId, item.repo || repo(), { markRead: true }),
  onShowDiff: handleShowDiff,
  onCancelTask: handleCancel,
  onClearChat: clearConversation,
  onNotice: (msg) => addMessage("assistant", msg),
});

const toolsSheet = createToolsSheet({
  api,
  getRepo: repo,
  getTask: () => currentTask,
  onMentionFile: (path) => addAttachment({ kind: "mention", name: path, path }),
});

const itemSheet = createItemSheet({
  api,
  getAllowedRepos: () => allowedRepos,
  onChanged: () => homeView.refresh(),
  onNotice: (msg) => addMessage("assistant", msg),
});

const homeView = createHomeView({
  api,
  getAllowedRepos: () => allowedRepos,
  getShowArchived: () => showArchived,
  onNewChat: (targetRepo) => { setRepo(targetRepo); clearConversation(); showChatView(); input.focus(); },
  onOpenTask: (item) => loadTaskById(item.taskId, item.repo, { markRead: true }),
  onOpenItemMenu: (item) => itemSheet.open(item),
  onOpenTools: (target) => toolsSheet.open(target),
  onOpenSettings: () => settingsSheet.open(),
});

const settingsSheet = createSettingsSheet({
  getApprovalMode: () => approvalMode,
  setApprovalMode: (next) => {
    approvalMode = next;
    localStorage.setItem("v2_approval_mode", approvalMode);
    syncApprovalModeUi();
  },
  getShowArchived: () => showArchived,
  setShowArchived: (next) => {
    showArchived = next;
    localStorage.setItem("v2_show_archived", next ? "1" : "0");
  },
  onRefreshHome: () => homeView.renderGroups(),
});

$("#open-context").addEventListener("click", () => contextSheet.open("main"));
$("#chat-tools-btn").addEventListener("click", () => toolsSheet.open("main"));
$("#nav-back").addEventListener("click", showHomeView);

$("#composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sending) return;
  const text = input.value.trim();
  const targetRepo = repo();
  if (!text) return;
  const activeTaskId = currentTask && !isTerminalStatus(currentTask.status) ? currentTask.taskId : null;
  const sentAttachments = [...attachments];
  input.value = "";
  input.style.height = "auto";
  attachments = [];
  renderAttachments();
  const mentions = sentAttachments.filter((a) => a.kind === "mention" && !text.includes(a.path || a.name))
    .map((a) => "@" + (a.path || a.name)).join(" ");
  addMessage("user", mentions ? text + "\n" + mentions : text);
  sending = true;
  sendBtn.disabled = true;
  try {
    const result = await api.chat(text, targetRepo, activeTaskId, {
      preferredProvider: selectedModel.provider || undefined,
      preferredModel: selectedModel.model || undefined,
      approvalMode,
      attachments: sentAttachments,
    });
    if (result.kind === "chat") {
      if (!selectedModel.provider && result.modelUsed?.model) menus.renderModelLabel(result.modelUsed);
      addMessage("assistant", result.reply, { modelUsed: result.modelUsed, retryText: text });
    } else if (!activeTaskId) {
      expanded = false;
      paint({
        taskId: result.taskId, repo: targetRepo, status: result.status, instruction: text,
        steps: result.steps, modelUsed: result.modelUsed,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
      const params = new URLSearchParams(location.search);
      params.set("repo", targetRepo);
      params.set("taskId", result.taskId);
      history.replaceState(null, "", "?" + params);
      poll(result.taskId, targetRepo);
    } else {
      addMessage("assistant", "已将补充纠偏指令加入当前任务。");
      if (currentTask?.taskId && currentTask?.repo) {
        try { paint(await api.task(currentTask.taskId, currentTask.repo)); } catch {}
      }
    }
  } catch (error) {
    addMessage("assistant", "请求失败：" + error.message, { retryText: text });
  } finally {
    sending = false;
    sendBtn.disabled = false;
    syncComposerMode();
  }
});

input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = Math.min(140, input.scrollHeight) + "px";
  if (input.value === "/") { input.value = ""; contextSheet.open("actions"); }
  else if (/(?:^|\s)@$/.test(input.value)) { input.value = input.value.replace(/@$/, ""); contextSheet.open("mention"); }
});
input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); $("#composer").requestSubmit(); }
});

function toggleProgressExpanded() {
  if (!currentTask) return;
  expanded = !expanded;
  renderProgress(panel, currentTask, expanded);
}
panel.querySelector(".progress-summary").addEventListener("click", (e) => {
  if (!e.target.closest("#cancel-task")) toggleProgressExpanded();
});
panel.querySelector(".progress-summary").addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleProgressExpanded(); }
});

$("#cancel-task").addEventListener("click", handleCancel);
$("#show-diff").addEventListener("click", handleShowDiff);
$("#close-diff").addEventListener("click", () => $("#diff-dialog").close());
approveCancelBtn.addEventListener("click", () => resetApproveArm());

approveBtn.addEventListener("click", async () => {
  if (!currentTask) return;
  if (approvalMode === "confirm_each" && !confirmApproveArmed) {
    confirmApproveArmed = true;
    approveBtn.textContent = "确认批准";
    approveBtn.classList.add("armed");
    approveCancelBtn.hidden = false;
    return;
  }
  await executeApprove();
});

deployBtn?.addEventListener("click", async () => {
  if (!currentTask) return;
  deployBtn.disabled = true;
  const prev = deployBtn.textContent;
  deployBtn.textContent = "部署中…";
  try {
    const result = await api.deploy(currentTask.taskId, currentTask.repo);
    addMessage("assistant", result.message || (result.versionId ? "部署成功，新 Version ID：`" + result.versionId + "`" : "已触发部署。"));
    paint(await api.task(currentTask.taskId, currentTask.repo));
  } catch (error) {
    addMessage("assistant", "部署失败：" + error.message);
  } finally {
    deployBtn.disabled = false;
    deployBtn.textContent = prev;
  }
});

approvalModeBtn.addEventListener("click", () => {
  approvalMode = approvalMode === "confirm_each" ? "direct_approve" : "confirm_each";
  localStorage.setItem("v2_approval_mode", approvalMode);
  confirmApproveArmed = false;
  approveCancelBtn.hidden = true;
  approveBtn.classList.remove("armed");
  syncApprovalModeUi();
});

setInterval(() => {
  if (currentTask && !isTerminalStatus(currentTask.status)) renderProgress(panel, currentTask, expanded);
}, 1000);

renderIdleProgress(panel);
syncApprovalModeUi();
syncTopbar();

const fixture = new URLSearchParams(location.search).get("fixture");
if (fixture) {
  showChatView();
  renderFixtureView({
    fixture,
    setRepo,
    addMessage,
    paint,
    showDiff,
    setExpanded: (v) => { expanded = v; },
    input,
    sendBtn,
    approveBtn,
  });
} else {
  try {
    const session = await api.session();
    allowedRepos = Array.isArray(session.allowedRepos) ? session.allowedRepos : [];
    if (session.configuredProviders) menus.setConfiguredProviders(session.configuredProviders);
    const email = session.user?.email || session.user?.id || "";
    for (const sEl of [$("#session-state"), $("#home-avatar")]) {
      if (!sEl) continue;
      sEl.textContent = email ? email.slice(0, 2).toUpperCase() : "已登";
      sEl.title = email || "已登录";
      sEl.classList.add("signed-in");
      sEl.removeAttribute("href");
    }
    const params = new URLSearchParams(location.search);
    const id = params.get("taskId");
    const repository = params.get("repo");
    const viewParam = params.get("view");
    if (repository) setRepo(repository);
    else if (!repo() && allowedRepos.length) setRepo(allowedRepos[0]);
    menus.renderTopbarRepos();
    if (id && repo()) {
      await loadTaskById(id, repo());
    } else if (viewParam === "chat") {
      showChatView();
    } else {
      showHomeView();
    }
  } catch {
    $("#session-state").textContent = "登录";
    $("#home-avatar").textContent = "登录";
  }
}
