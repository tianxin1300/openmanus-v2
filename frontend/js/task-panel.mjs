export function createAssistantStream({ container, createElement }) {
  let element = null, text = "";
  function begin() {
    finish();
    element = createElement({ role: "assistant", text: "思考中…" });
    element.dataset.streaming = "true";
    container.append(element);
    container.scrollTop = container.scrollHeight;
  }
  function append(delta) {
    if (!element || !delta) return;
    text += String(delta);
    const body = element.querySelector(".msg-body");
    if (body) body.textContent = text;
    container.scrollTop = container.scrollHeight;
  }
  function finish() { element?.remove(); element = null; text = ""; }
  return { begin, append, finish };
}

import { t } from "./i18n.mjs";
import { isTerminalStatus, formatStepDuration, localizeStatusLabel } from "./progress.mjs";
import { createTaskStreams } from "./task-stream.mjs";

const MAX_LINES = 2000;
const REFRESH_TYPES = new Set(["status", "step", "ci", "deploy", "exec.finished", "tool.call.finished", "tool.mount.failed", "tool.approval.requested", "task.spawned", "assistant.delta"]);
const isAwaitingApproval = (status) => status === "AWAITING_APPROVAL";
const KIND_LABELS = { exec: "命令执行", command: "命令输出", status: "状态变更", step: "执行步骤", ci: "自动检查", deploy: "生产部署", warning: "实时日志提醒", tool: "工具调用", approval: "操作审批", router: "语义路由", spawn: "独立任务" };
const CI_LABELS = { pending: "进行中", queued: "排队中", in_progress: "进行中", completed: "已完成", success: "已通过", failure: "未通过", cancelled: "已取消", timed_out: "已超时", skipped: "已跳过", failed: "失败", unconfirmed: "未确认" };
const locCi = (s) => CI_LABELS[String(s || "").toLowerCase()] || "处理中";
const isPanelFinished = (status, deployStatus = null, lastTurnStatus = null) =>
  (status === "CHAT" && Boolean(lastTurnStatus && lastTurnStatus !== "pending")) ||
  (isTerminalStatus(status) && !isAwaitingApproval(status) && deployStatus !== "pending");
const isPanelRunning = (status, deployStatus = null, lastTurnStatus = null) => !isPanelFinished(status, deployStatus, lastTurnStatus) && !isAwaitingApproval(status);

export function createTaskState(summary = {}) {
  const state = {
    taskId: summary.taskId, repo: summary.repo,
    title: summary.customTitle || summary.instruction || "",
    status: summary.status || "", deployStatus: summary.deployStatus || null, lastTurnStatus: summary.lastTurnStatus || null,
    createdAt: summary.createdAt || null, finishedAt: null,
    lastSeq: 0, execCommandCounts: {}, startedCommandKeys: {}, toolMountCount: null, steps: summary.phase ? [{ key: "phase:" + summary.phase, kind: "status", title: summary.phaseLabel || "思考中", status: "in_progress", durationMs: null, lines: [] }] : [], lines: [], streamWarning: null,
  };
  return summary.streamWarning ? applyTaskSummary(state, { streamWarning: summary.streamWarning }) : state;
}

const stripAnsi = (value) => String(value ?? "").replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "");

function pushLines(target, lines) {
  target.push(...lines.map(stripAnsi));
  if (target.length > MAX_LINES) target.splice(0, target.length - MAX_LINES);
}

function upsertStep(state, key, patch) {
  let step = state.steps.find((item) => item.key === key);
  if (!step) { step = { key, kind: patch.kind, title: "", status: "pending", durationMs: null, lines: [] }; state.steps.push(step); }
  Object.assign(step, patch);
  return step;
}

export function reduceTaskEvent(state, event) {
  if (!event || event.seq <= state.lastSeq) return state;
  state.lastSeq = event.seq;
  const data = event.data || {};
  const call = data.toolCallId || "";
  if (event.type === "exec.started") {
    const commands = Array.isArray(data.commands) ? data.commands : [];
    state.execCommandCounts[call] = commands.length;
    const singleCommand = commands.length === 1;
    upsertStep(state, singleCommand ? "cmd:" + call + ":0" : "exec:" + call, { kind: singleCommand ? "command" : "exec", title: commands.join(" && "), status: "in_progress" });
  } else if (event.type === "command.started") {
    const commandKey = "cmd:" + call + ":" + data.index;
    upsertStep(state, commandKey, { kind: "command", title: data.command || "", status: "in_progress" });
    if (!state.startedCommandKeys[commandKey]) { pushLines(state.lines, ["$ " + (data.command || "")]); state.startedCommandKeys[commandKey] = true; }
  } else if (event.type === "output") {
    const lines = Array.isArray(data.lines) ? data.lines : [];
    const step = state.steps.find((item) => item.key === "cmd:" + call + ":" + data.index) || state.steps.find((item) => item.key === "exec:" + call);
    if (step) pushLines(step.lines, lines);
    pushLines(state.lines, lines);
  } else if (event.type === "command.finished") {
    upsertStep(state, "cmd:" + call + ":" + data.index, { kind: "command", status: data.exitCode === 0 && !data.timedOut ? "completed" : "failed", durationMs: data.durationMs ?? null, exitCode: data.exitCode });
  } else if (event.type === "exec.finished") {
    const singleCommand = state.execCommandCounts?.[call] === 1;
    upsertStep(state, singleCommand ? "cmd:" + call + ":0" : "exec:" + call, { kind: singleCommand ? "command" : "exec", status: data.status === "completed" ? "completed" : "failed", durationMs: data.durationMs ?? null });
  } else if (event.type === "stream.warning") {
    const msg = data.message || "实时日志推送异常，已回退为最终日志尾部兜底。";
    state.streamWarning = msg;
    pushLines(state.lines, ["⚠ " + msg]);
    upsertStep(state, "warn:" + (data.code || event.seq), { kind: "warning", title: msg, status: "failed" });
  } else if (event.type === "status") {
    state.status = data.to || state.status;
    state.finishedAt = isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus) ? (event.at || new Date().toISOString()) : null;
    upsertStep(state, "status:" + event.seq, { kind: "status", title: t("bgStatusChange", { from: data.from ? localizeStatusLabel(data.from) : "初始", to: data.to ? localizeStatusLabel(data.to) : "处理中" }), status: "completed", durationMs: data.durationMs ?? null });
  } else if (event.type === "step") {
    upsertStep(state, "step:" + data.id, { kind: "step", title: data.title || t("bgStepFallback"), status: data.status || "pending", durationMs: data.durationMs ?? null });
  } else if (event.type === "ci" || event.type === "deploy") {
    const done = data.status === "completed" && (data.conclusion || "success") === "success";
    if (event.type === "deploy") {
      state.deployStatus = data.status || state.deployStatus;
      if (state.deployStatus === "pending") state.finishedAt = null;
      else if (isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus)) state.finishedAt = event.at || state.finishedAt || new Date().toISOString();
    }
    upsertStep(state, event.type, { kind: event.type, title: t(event.type === "ci" ? "bgCi" : "bgDeploy", { status: locCi(data.conclusion || data.status) }), status: data.status === "pending" ? "in_progress" : done ? "completed" : "failed", url: data.runUrl || null });
  } else if (event.type === "tool.mounted") {
    const count = Number(data.count) || 0;
    const label = "工具已挂载（" + count + " 项）";
    if (state.toolMountCount !== count) { pushLines(state.lines, ["[工具] " + label]); state.toolMountCount = count; }
    upsertStep(state, "tool:mounted", { kind: "tool", title: label, status: "completed" });
  } else if (event.type === "tool.mount.failed") {
    const label = data.message || "工具清单拉取失败，工具未挂载。";
    pushLines(state.lines, ["⚠ [工具未挂载] " + label]);
    upsertStep(state, "tool:mount-failed", { kind: "warning", title: label, status: "failed" });
  } else if (event.type === "tool.call.started") {
    const label = "调用工具：" + (data.tool || "unknown");
    pushLines(state.lines, ["→ " + label + (data.args ? " " + data.args : "")]);
    upsertStep(state, "tool:" + (call || event.seq), { kind: "tool", title: label, status: "in_progress" });
  } else if (event.type === "tool.call.finished") {
    const ok = Boolean(data.ok), txt = ok ? (data.result || "成功") : (data.error || "失败");
    pushLines(state.lines, [(ok ? "✓ " : "✗ ") + (data.tool || "unknown") + "：" + String(txt).slice(0, 300)]);
    const step = upsertStep(state, "tool:" + (call || event.seq), { kind: "tool", title: (data.tool || "tool") + (ok ? "（已完成）" : "（失败）"), status: ok ? "completed" : "failed" });
    pushLines(step.lines, [String(txt).slice(0, 600)]);
  } else if (event.type === "tool.approval.requested" || event.type === "tool.approval.approved" || event.type === "tool.approval.rejected") {
    const tag = event.type.endsWith("requested") ? "等待批准" : event.type.endsWith("approved") ? "已批准" : "已拒绝";
    const status = event.type.endsWith("requested") ? "in_progress" : event.type.endsWith("approved") ? "completed" : "failed";
    const title = "[" + tag + "] " + (data.tool || data.command || "写操作");
    pushLines(state.lines, [title]);
    upsertStep(state, "approval:" + (call || event.seq), { kind: "approval", title, status });
  } else if (event.type === "router.classified") {
    const label = "语义路由：" + (data.label || data.route || "需澄清") + "（" + (data.confidence ?? 0) + "）";
    upsertStep(state, "router:" + event.seq, { kind: "router", title: label, status: "completed" });
  } else if (event.type === "assistant.delta") {
    state.streamingText = (state.streamingText || "") + String(data.text || "");
  } else if (event.type === "task.spawned") {
    const label = "已拆出独立任务：" + String(data.spawnedTaskId || "").slice(0, 12);
    pushLines(state.lines, ["↗ " + label]);
    upsertStep(state, "spawn:" + event.seq, { kind: "spawn", title: label, status: "completed" });
  }
  return state;
}

export function acceptTaskEvent(state, event) {
  if (!state || !event || !Number.isSafeInteger(event.seq) || event.seq <= state.lastSeq) return false;
  reduceTaskEvent(state, event);
  return true;
}

export function applyTaskSummary(state, summary = {}) {
  if (!state || !summary) return state;
  if (summary.status) state.status = summary.status;
  if (Object.hasOwn(summary, "deployStatus")) state.deployStatus = summary.deployStatus || null;
  if (Object.hasOwn(summary, "lastTurnStatus")) state.lastTurnStatus = summary.lastTurnStatus || null;
  if (summary.customTitle || summary.instruction) state.title = summary.customTitle || summary.instruction;
  if (summary.createdAt && !state.createdAt) state.createdAt = summary.createdAt;
  if (summary.streamWarning && state.streamWarning !== summary.streamWarning) {
    state.streamWarning = summary.streamWarning;
    pushLines(state.lines, ["⚠ " + summary.streamWarning]);
    upsertStep(state, "warn:snapshot", { kind: "warning", title: summary.streamWarning, status: "failed" });
  }
  if (isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus)) {
    state.finishedAt = state.finishedAt || summary.updatedAt || new Date().toISOString();
  } else {
    state.finishedAt = null;
  }
  return state;
}

export function formatTaskStepMeta(step = {}) {
  return [step.exitCode !== undefined && step.exitCode !== 0 ? t("bgExit", { code: step.exitCode }) : "", Number.isFinite(step.durationMs) && step.durationMs > 0 ? formatStepDuration(step.durationMs) : ""].filter(Boolean).join(" · ");
}

export function runtimeLabel(state, nowMs = Date.now()) {
  const start = Date.parse(state.createdAt || "");
  if (!Number.isFinite(start)) return "";
  const end = state.finishedAt && !isAwaitingApproval(state.status) ? Date.parse(state.finishedAt) : nowMs;
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  const text = seconds >= 60 ? Math.floor(seconds / 60) + "m" + String(seconds % 60).padStart(2, "0") + "s" : seconds + "s";
  if (isAwaitingApproval(state.status)) return t("bgAwaitingApproval", { time: text });
  return t(state.finishedAt ? "bgFinished" : "bgRuntime", { time: text });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createTaskPanel({ api, getRepo, onTaskEvent, onListChanged, EventSourceImpl = globalThis.EventSource }) {
  const states = new Map();
  let activeId = null, open = false, renderQueued = false;
  const toggle = el("button", "bg-task-toggle");
  toggle.type = "button";
  toggle.hidden = true;
  const panel = el("aside", "bg-task-panel");
  panel.hidden = true;
  panel.setAttribute("aria-label", t("bgTasks"));
  const head = el("header", "bg-task-head");
  const closeBtn = el("button", "bg-task-close", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", t("close"));
  const clearBtn = el("button", "bg-task-clear-btn", t("bgClearFinishedBtn"));
  clearBtn.type = "button";
  clearBtn.addEventListener("click", async () => {
    const repo = getRepo?.() || states.get(activeId)?.repo || "";
    if (!repo || !api.clearFinishedTasks) return;
    clearBtn.disabled = true;
    try { const result = await api.clearFinishedTasks(repo); const done = new Set([...states.values()].filter((s) => s.repo === repo && isPanelFinished(s.status, s.deployStatus, s.lastTurnStatus)).map((s) => s.taskId)); for (const id of done) { streams.close?.(id); states.delete(id); } if (activeId && !states.has(activeId)) activeId = states.keys().next().value || null; render(); onListChanged?.(); clearBtn.textContent = t("bgClearedToast", { count: result?.deleted ?? done.size }); setTimeout(() => { clearBtn.textContent = t("bgClearFinishedBtn"); clearBtn.disabled = false; }, 1800); } catch (err) { clearBtn.textContent = t("bgActionFailed", { error: err?.message || "unknown" }); clearBtn.disabled = false; }
  });
  head.append(el("strong", "", t("bgTasks")), clearBtn, closeBtn);
  const tabs = el("div", "bg-task-tabs");
  tabs.setAttribute("role", "tablist");
  const body = el("div", "bg-task-body");
  panel.append(head, tabs, body);
  document.body.append(toggle, panel);

  const notifyList = debounce(() => onListChanged?.(), 800);
  function receiveEvent(taskId, event) {
    const state = states.get(taskId);
    if (!acceptTaskEvent(state, event)) return;
    if (REFRESH_TYPES.has(event.type)) { onTaskEvent?.(taskId, state.repo, event); notifyList(); }
    scheduleRender();
  }
  const streams = createTaskStreams({
    urlFor: (taskId, repo) => api.taskEventsUrl(taskId, repo),
    EventSourceImpl,
    onEvent: receiveEvent,
    onEnd: (taskId) => {
      const state = states.get(taskId);
      if (state && !state.finishedAt && isPanelFinished(state.status, state.deployStatus)) state.finishedAt = new Date().toISOString();
      notifyList();
      scheduleRender();
    },
  });

  function debounce(fn, ms) {
    let timer = null;
    return () => { clearTimeout(timer); timer = setTimeout(fn, ms); };
  }
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }
  function track(summary, { focus = false, resubscribe = false, open: openPanel = false, subscribe = true } = {}) {
    if (!summary?.taskId || !summary.repo) return;
    if (!states.has(summary.taskId)) states.set(summary.taskId, applyTaskSummary(createTaskState(summary), summary));
    else applyTaskSummary(states.get(summary.taskId), summary);
    if (subscribe) streams.open(summary.taskId, summary.repo, { restart: resubscribe });
    if (focus || !activeId) activeId = summary.taskId;
    if (openPanel) open = true;
    scheduleRender();
  }
  function refresh(summary, { resubscribe = false, focus = false } = {}) {
    if (!summary?.taskId || !summary.repo) return;
    if (!states.has(summary.taskId)) { track(summary, { focus, resubscribe }); return; }
    applyTaskSummary(states.get(summary.taskId), summary);
    if (resubscribe) streams.open(summary.taskId, summary.repo, { restart: true });
    scheduleRender();
  }
  async function discover() {
    try {
      const data = await api.tasks(getRepo());
      const items = Array.isArray(data) ? data : data?.tasks || [];
      items.filter((item) => item?.threadType !== "chat" && states.has(item.taskId)).forEach((item) => refresh(item));
      items.filter((item) => item?.threadType !== "chat" && !states.has(item.taskId) && (!isPanelFinished(item.status, item.deployStatus, item.lastTurnStatus) || item.streamWarning)).slice(0, 4).forEach((item) => track(item));
    } catch { /* Signed-out or offline: the panel stays hidden. */ }
  }
  function renderStep(step) {
    const details = el("details", "bg-step");
    details.dataset.state = step.status;
    details.open = step.status === "in_progress" || step.status === "failed";
    const summary = el("summary", "bg-step-head");
    summary.append(el("span", "bg-step-dot"), el("span", "bg-step-title", step.title || KIND_LABELS[step.kind] || t("bgStepFallback")));
    const meta = formatTaskStepMeta(step);
    if (meta) summary.append(el("small", "bg-step-meta", meta));
    details.append(summary);
    if (step.lines.length) details.append(el("pre", "bg-term bg-step-term", step.lines.join("\n")));
    else if (step.url) { const link = el("a", "bg-step-link", step.url); link.href = step.url; link.target = "_blank"; link.rel = "noopener noreferrer"; details.append(link); }
    return details;
  }
  function render() {
    toggle.hidden = states.size === 0;
    const active = [...states.values()].filter((s) => !isPanelFinished(s.status, s.deployStatus)).length;
    toggle.textContent = t("bgTasksCount", { count: active || states.size });
    toggle.dataset.running = active ? "true" : "false";
    panel.hidden = !open || states.size === 0;
    if (panel.hidden) return;
    tabs.replaceChildren(...[...states.values()].map((state) => {
      const tab = el("button", "bg-task-tab");
      tab.type = "button";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(state.taskId === activeId));
      tab.dataset.status = state.status;
      tab.dataset.running = String(!isPanelFinished(state.status, state.deployStatus));
      tab.dataset.taskId = state.taskId;
      tab.append(el("span", "bg-tab-title", (state.title || t("bgUntitled")).slice(0, 24)), el("small", "bg-tab-time", runtimeLabel(state)));
      tab.addEventListener("click", () => { activeId = state.taskId; streams.open(state.taskId, state.repo); render(); });
      return tab;
    }));
    const state = states.get(activeId);
    if (!state) { body.replaceChildren(); return; }
    const removeFromPanel = (id) => {
      streams.close?.(id);
      states.delete(id);
      activeId = states.keys().next().value || null;
      render();
      onListChanged?.();
    };
    const makeAction = (label, cls, handler) => {
      const btn = el("button", "bg-task-action-btn " + cls, label);
      btn.type = "button";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = t("bgActionBusy");
        try { await handler(); removeFromPanel(state.taskId); }
        catch (err) {
          state.streamWarning = t("bgActionFailed", { error: err?.message || "unknown" });
          btn.disabled = false;
          btn.textContent = label;
          render();
        }
      });
      return btn;
    };
    const makeStopAction = () => {
      const btn = el("button", "bg-task-action-btn stop", t("bgStopBtn"));
      btn.type = "button";
      btn.dataset.action = "stop-task";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = t("bgActionBusy");
        try { const result = await api.cancel(state.taskId, state.repo); state.status = result?.status || "CANCELLED"; state.finishedAt = new Date().toISOString(); pushLines(state.lines, ["■ " + t("bgStoppedToast")]); upsertStep(state, "task:stopped", { kind: "status", title: t("bgStoppedToast"), status: "completed" }); streams.close?.(state.taskId); render(); onListChanged?.(); } catch (err) { state.streamWarning = t("bgActionFailed", { error: err?.message || "unknown" }); btn.disabled = false; btn.textContent = t("bgStopBtn"); render(); }
      });
      return btn;
    };
    const actions = [];
    if (isPanelRunning(state.status) && api.cancel) actions.push(makeStopAction());
    if (isAwaitingApproval(state.status) && api.expireTask) {
      actions.push(makeAction(t("bgExpireBtn"), "expire", () => api.expireTask(state.taskId, state.repo)));
    }
    if ((isAwaitingApproval(state.status) || isPanelFinished(state.status, state.deployStatus)) && api.deleteTask) {
      actions.push(makeAction(t("bgDeleteBtn"), "delete", () => api.deleteTask(state.taskId, state.repo)));
    }
    const actionBar = actions.length ? el("div", "bg-task-actions") : null;
    if (actionBar) actionBar.append(...actions);
    const warn = state.streamWarning ? el("p", "bg-stream-warning", "实时日志提醒：" + state.streamWarning) : null;
    const term = el("pre", "bg-term", state.lines.length ? state.lines.join("\n") : t("bgTerminalEmpty"));
    const steps = el("div", "bg-steps");
    steps.append(...state.steps.map(renderStep));
    body.replaceChildren(...(actionBar ? [actionBar] : []), ...(warn ? [warn] : []), el("h4", "bg-section", t("bgTerminal")), term, el("h4", "bg-section", t("bgSteps")), steps);
    term.scrollTop = term.scrollHeight;
  }

  toggle.addEventListener("click", () => { open = !open; render(); });
  closeBtn.addEventListener("click", () => { open = false; render(); });
  setInterval(() => {
    if (!open || panel.hidden) return;
    for (const tab of tabs.children) {
      const state = states.get(tab.dataset.taskId), time = tab.querySelector(".bg-tab-time");
      if (state && time) time.textContent = runtimeLabel(state);
    }
  }, 1000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { discover(); notifyList(); } });
  return { track, refresh, discover, event: (taskId, event) => receiveEvent(taskId, event), has: (taskId) => states.has(taskId), state: (taskId) => states.get(taskId) };
}