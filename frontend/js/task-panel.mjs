// Single-line collapsible work summary embedded in the assistant message flow.
import { t } from "./i18n.mjs";
import { isTerminalStatus, formatStepDuration } from "./progress.mjs";
import { createTaskStreams } from "./task-stream.mjs";
const MAX_LINES = 2000;
const REFRESH_TYPES = new Set([
  "status", "step", "ci", "deploy", "exec.started", "exec.finished",
  "command.started", "output", "command.finished", "tool.call.started",
  "tool.call.finished", "tool.mount.failed", "tool.approval.requested",
  "task.spawned", "assistant.delta",
]);
const CI_LABELS = {
  pending: "进行中", queued: "排队中", in_progress: "进行中", completed: "已完成",
  success: "已通过", failure: "未通过", cancelled: "已取消", timed_out: "已超时",
  skipped: "已跳过", failed: "失败", unconfirmed: "未确认",
};
const isAwaitingApproval = (status) => status === "AWAITING_APPROVAL";
const locCi = (s) => CI_LABELS[String(s || "").toLowerCase()] || "处理中";
const isPanelFinished = (status, deployStatus = null, lastTurnStatus = null) =>
  (status === "CHAT" && Boolean(lastTurnStatus && lastTurnStatus !== "pending")) ||
  (isTerminalStatus(status) && !isAwaitingApproval(status) && deployStatus !== "pending");
const isPanelRunning = (status, deployStatus = null, lastTurnStatus = null) =>
  !isPanelFinished(status, deployStatus, lastTurnStatus) && !isAwaitingApproval(status);
export const stripAnsi = (value) => String(value ?? "").replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "");
export function formatWorkDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return s >= 60 ? `${Math.floor(s / 60)}分${s % 60}秒` : `${s}秒`;
}
export function aggregateFileDiff(state) {
  let additions = 0, deletions = 0, hasDiff = false;
  for (const step of state?.steps || []) {
    if (typeof step.additions === "number" && step.additions >= 0) { additions += step.additions; hasDiff = true; }
    if (typeof step.deletions === "number" && step.deletions >= 0) { deletions += step.deletions; hasDiff = true; }
  }
  return { additions, deletions, hasDiff };
}
export function formatWorkSummaryText(state, nowMs = Date.now()) {
  const startMs = Number.isFinite(state?.turnStartedAt)
    ? state.turnStartedAt
    : (Date.parse(state?.createdAt || "") || nowMs);
  const done = Boolean(state?.finishedAt && !isAwaitingApproval(state?.status));
  const endMs = done ? (Number.isFinite(state?.turnFinishedAt) ? state.turnFinishedAt : (Date.parse(state.finishedAt) || nowMs)) : nowMs;
  const dur = formatWorkDuration((endMs - startMs) / 1000);
  const diff = aggregateFileDiff(state);
  const diffText = diff.hasDiff && (diff.additions > 0 || diff.deletions > 0) ? ` +${diff.additions} -${diff.deletions}` : "";
  if (isAwaitingApproval(state?.status)) return { label: `等待批准 ${dur}`, diff, diffText, running: false };
  return done
    ? { label: `工作了${dur}`, diff, diffText, running: false }
    : { label: `正在工作 ${dur}`, diff, diffText, running: true };
}
function pushUniqueLines(target, lines) {
  for (const raw of lines) {
    const clean = stripAnsi(raw);
    if (clean !== "") target.push(clean);
  }
  if (target.length > MAX_LINES) target.splice(0, target.length - MAX_LINES);
}
function parseJsonSafe(raw) {
  if (raw && typeof raw === "object") return raw;
  try { return JSON.parse(String(raw || "")); } catch { return null; }
}
function toolCallIdOf(data = {}) {
  return String(data.toolCallId || data.tool_call_id || "").trim();
}
function finalizeRunningSteps(state, endMs) {
  const failed = state.status === "FAILED" || state.status === "TIMED_OUT";
  for (const s of state.steps) {
    if (s.status !== "in_progress") continue;
    s.status = failed ? "failed" : "completed";
    s.finishedAt = endMs;
    if (s.durationMs === null && s.startedAt) s.durationMs = Math.max(0, endMs - s.startedAt);
  }
  state.turnFinishedAt = endMs;
}
function upsertStep(state, key, patch) {
  let step = state.steps.find((item) => item.key === key);
  if (!step) {
    step = {
      key, toolCallId: patch.toolCallId || "", title: "", status: "pending",
      durationMs: null, startedAt: patch.startedAt || Date.now(), finishedAt: null,
      lines: [], seenBatches: new Set(), branch: "", commitSha: "", path: "",
      additions: null, deletions: null, url: null, exitCode: undefined,
    };
    state.steps.push(step);
  }
  Object.assign(step, patch);
  if (step.status === "completed" || step.status === "failed") {
    if (!step.finishedAt) step.finishedAt = Date.now();
    if (step.durationMs === null && step.startedAt) step.durationMs = Math.max(0, step.finishedAt - step.startedAt);
  }
  if (!Number.isFinite(state.turnStartedAt)) state.turnStartedAt = step.startedAt;
  return step;
}
function findStepForOutput(state, callId, index) {
  const cmdKey = `cmd:${callId}:${index}`;
  let step = state.steps.find((item) => item.key === cmdKey);
  if (step) return step;
  if (callId) {
    step = state.steps.find((item) => item.key === `exec:${callId}`)
      || state.steps.find((item) => item.key === `tool:${callId}`);
    if (step) return step;
    // Pin early/out-of-order output strictly to its own toolCallId so it never bleeds into another call.
    return upsertStep(state, cmdKey, { toolCallId: callId, title: "", status: "in_progress" });
  }
  return null;
}
export function createAssistantStream({ container, createElement } = {}) {
  let bubble = null, bodyEl = null, summaryHost = null, text = "";
  function ensureBubble() {
    if (bubble) return bubble;
    if (!container) return null;
    if (typeof createElement === "function") {
      bubble = createElement({ role: "assistant", text: "" });
      bubble.classList?.add?.("streaming");
      bodyEl = bubble.querySelector?.(".msg-body") || bubble;
    } else if (typeof document !== "undefined") {
      bubble = document.createElement("article");
      bubble.className = "message assistant streaming";
      bodyEl = document.createElement("div");
      bodyEl.className = "msg-body msg-stream-body";
      bubble.append(bodyEl);
    }
    container.querySelector?.("#welcome")?.remove?.();
    if (bubble && container.append) container.append(bubble);
    return bubble;
  }
  function begin() { finish(); text = ""; }
  function append(delta) {
    const chunk = String(delta || "");
    if (!chunk) return;
    ensureBubble();
    text += chunk;
    if (bodyEl) bodyEl.textContent = text;
    if (container && typeof container.scrollTop === "number" && typeof container.scrollHeight === "number") container.scrollTop = container.scrollHeight;
  }
  function attachSummary(host) {
    if (!host) return;
    ensureBubble();
    if (summaryHost !== host && bubble) {
      summaryHost = host;
      if (bodyEl?.before) bodyEl.before(host);
      else if (bubble.prepend) bubble.prepend(host);
      else bubble.append?.(host);
    }
  }
  function finish({ keepSummary = false } = {}) {
    if (!bubble) { summaryHost = null; text = ""; return null; }
    if (keepSummary && summaryHost) {
      bubble.classList?.remove?.("streaming");
      const saved = summaryHost;
      bubble = null; bodyEl = null; summaryHost = null; text = "";
      return saved;
    }
    bubble.remove?.();
    bubble = null; bodyEl = null; summaryHost = null; text = "";
    return null;
  }
  return { begin, append, ensureBubble, attachSummary, getSummaryHost: () => summaryHost, getText: () => text, finish, bubble: () => bubble };
}
export function createTaskState(summary = {}) {
  const createdMs = Date.parse(summary.createdAt || "");
  const state = {
    taskId: summary.taskId, repo: summary.repo,
    title: summary.customTitle || summary.instruction || "",
    status: summary.status || "", deployStatus: summary.deployStatus || null,
    lastTurnStatus: summary.lastTurnStatus || null,
    createdAt: summary.createdAt || null, finishedAt: null,
    turnStartedAt: Number.isFinite(createdMs) ? createdMs : null,
    turnFinishedAt: null,
    lastSeq: 0, execCommandCounts: {}, startedCommandKeys: {}, toolMountCount: null,
    steps: [], lines: [], systemLogs: [], seenLogBatches: new Set(), streamWarning: null, streamingText: "",
  };
  return summary.streamWarning ? applyTaskSummary(state, { streamWarning: summary.streamWarning }) : state;
}
export function reduceTaskEvent(state, event) {
  if (!event || event.seq <= state.lastSeq) return state;
  state.lastSeq = event.seq;
  const data = event.data || {}, call = toolCallIdOf(data), atMs = Date.parse(event.at || "") || Date.now();
  if (event.type === "exec.started") {
    const commands = Array.isArray(data.commands) ? data.commands : [];
    state.execCommandCounts[call] = commands.length;
    const cmdText = commands.join(" && ");
    upsertStep(state, commands.length === 1 ? `cmd:${call}:0` : `exec:${call}`, { toolCallId: call, title: cmdText, status: "in_progress", startedAt: atMs });
  } else if (event.type === "command.started") {
    const idx = data.index ?? 0, key = `cmd:${call}:${idx}`, cmd = String(data.command || "");
    upsertStep(state, key, { toolCallId: call, title: cmd, status: "in_progress", startedAt: atMs });
    if (!state.startedCommandKeys[key]) { pushUniqueLines(state.lines, [`$ ${cmd}`]); state.startedCommandKeys[key] = true; }
  } else if (event.type === "output") {
    const idx = data.index ?? 0, stream = String(data.stream || "stdout");
    const rawLines = (Array.isArray(data.lines) ? data.lines : []).map(stripAnsi).filter((l) => l !== "");
    if (!rawLines.length) return state;
    const batchKey = `${call}|${idx}|${stream}|${rawLines.join("\n")}`;
    const step = findStepForOutput(state, call, idx);
    if (step) {
      if (step.seenBatches.has(batchKey)) return state;
      step.seenBatches.add(batchKey);
      pushUniqueLines(step.lines, rawLines);
    }
    if (!state.seenLogBatches.has(batchKey)) { state.seenLogBatches.add(batchKey); pushUniqueLines(state.lines, rawLines); }
  } else if (event.type === "command.finished") {
    const idx = data.index ?? 0;
    upsertStep(state, `cmd:${call}:${idx}`, {
      toolCallId: call, status: data.exitCode === 0 && !data.timedOut ? "completed" : "failed",
      exitCode: data.exitCode, durationMs: data.durationMs ?? null, finishedAt: atMs,
    });
  } else if (event.type === "exec.finished") {
    const key = state.execCommandCounts?.[call] === 1 ? `cmd:${call}:0` : `exec:${call}`;
    const patch = { toolCallId: call, status: data.status === "completed" ? "completed" : "failed", durationMs: data.durationMs ?? null, finishedAt: atMs };
    if (data.afterSha) patch.commitSha = String(data.afterSha).slice(0, 8);
    if (data.runUrl) patch.url = data.runUrl;
    upsertStep(state, key, patch);
  } else if (event.type === "stream.warning") {
    const msg = stripAnsi(data.message || "日志推送已回退到最终结果兜底。");
    state.streamWarning = msg; pushUniqueLines(state.systemLogs, [msg]);
  } else if (event.type === "status") {
    state.status = data.to || state.status;
    state.finishedAt = isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus) ? (event.at || new Date().toISOString()) : null;
    if (state.finishedAt) finalizeRunningSteps(state, atMs);
  } else if (event.type === "step") {
    upsertStep(state, `step:${data.id}`, { toolCallId: call, title: data.title || t("bgStepFallback"), status: data.status || "pending", durationMs: data.durationMs ?? null, startedAt: atMs });
  } else if (event.type === "ci" || event.type === "deploy") {
    const done = data.status === "completed" && (data.conclusion || "success") === "success";
    if (event.type === "deploy") {
      state.deployStatus = data.status || state.deployStatus;
      if (state.deployStatus === "pending") state.finishedAt = null;
      else if (isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus)) state.finishedAt = event.at || state.finishedAt || new Date().toISOString();
    }
    upsertStep(state, event.type, {
      toolCallId: call, title: t(event.type === "ci" ? "bgCi" : "bgDeploy", { status: locCi(data.conclusion || data.status) }),
      status: data.status === "pending" ? "in_progress" : done ? "completed" : "failed",
      url: data.runUrl || null, finishedAt: data.status === "pending" ? null : atMs,
    });
  } else if (event.type === "tool.mounted") {
    state.toolMountCount = Number(data.count) || 0;
  } else if (event.type === "tool.mount.failed") {
    const label = stripAnsi(data.message || "工具清单拉取失败，工具未挂载。");
    pushUniqueLines(state.systemLogs, [label]); state.streamWarning = label;
  } else if (event.type === "tool.call.started") {
    const tool = String(data.tool || "tool");
    if (tool === "workspace_exec") return state;
    const args = parseJsonSafe(data.args);
    const path = args?.path || data.target?.path || "", branch = args?.branch || data.target?.branch || "";
    const title = path ? `${tool} · ${path}` : branch ? `${tool} · ${branch}` : tool;
    const step = upsertStep(state, `tool:${call || event.seq}`, { toolCallId: call, title, status: "in_progress", startedAt: atMs, path, branch });
    if (data.args) pushUniqueLines(step.lines, [String(data.args)]);
  } else if (event.type === "tool.call.finished") {
    const tool = String(data.tool || "tool");
    if (tool === "workspace_exec") return state;
    const ok = Boolean(data.ok), rawTxt = ok ? (data.result || "已完成") : (data.error || "执行失败");
    const parsed = parseJsonSafe(data.result), key = `tool:${call || event.seq}`;
    const existing = state.steps.find((item) => item.key === key);
    const patch = { toolCallId: call, status: ok ? "completed" : "failed", finishedAt: atMs };
    if (parsed?.after_sha || parsed?.sha || parsed?.commit_sha) patch.commitSha = String(parsed.after_sha || parsed.sha || parsed.commit_sha).slice(0, 8);
    if (parsed?.branch) patch.branch = String(parsed.branch);
    if (typeof parsed?.additions === "number") patch.additions = parsed.additions;
    if (typeof parsed?.deletions === "number") patch.deletions = parsed.deletions;
    if (data.target?.path && !existing?.path) patch.path = data.target.path;
    const step = upsertStep(state, key, patch);
    if (!step.title) step.title = tool;
    pushUniqueLines(step.lines, [String(rawTxt).slice(0, 1200)]);
  } else if (event.type === "tool.approval.requested" || event.type === "tool.approval.approved" || event.type === "tool.approval.rejected") {
    const tag = event.type.endsWith("requested") ? "等待批准" : event.type.endsWith("approved") ? "已批准" : "已拒绝";
    const status = event.type.endsWith("requested") ? "in_progress" : event.type.endsWith("approved") ? "completed" : "failed";
    upsertStep(state, `approval:${call || event.seq}`, { toolCallId: call, title: `[${tag}] ${data.tool || data.command || "写操作"}`, status, startedAt: atMs });
  } else if (event.type === "assistant.delta") {
    state.streamingText = (state.streamingText || "") + String(data.text || "");
  } else if (event.type === "task.spawned") {
    upsertStep(state, `spawn:${event.seq}`, { toolCallId: call, title: `子任务 ${String(data.spawnedTaskId || "").slice(0, 12)}`, status: "completed", finishedAt: atMs });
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
    state.streamWarning = stripAnsi(summary.streamWarning);
    pushUniqueLines(state.systemLogs, [state.streamWarning]);
  }
  if (isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus)) {
    state.finishedAt = state.finishedAt || summary.updatedAt || new Date().toISOString();
    finalizeRunningSteps(state, Date.parse(state.finishedAt) || Date.now());
  } else {
    state.finishedAt = null;
    state.turnFinishedAt = null;
  }
  return state;
}
export function formatTaskStepMeta(step = {}, nowMs = Date.now()) {
  const exit = step.exitCode !== undefined && step.exitCode !== 0 ? t("bgExit", { code: step.exitCode }) : "";
  const dur = Number.isFinite(step.durationMs) && step.durationMs > 0
    ? formatStepDuration(step.durationMs)
    : (step.status === "in_progress" && Number.isFinite(step.startedAt) ? `${Math.max(0, Math.round((nowMs - step.startedAt) / 1000))}s` : "");
  return [exit, dur].filter(Boolean).join(" · ");
}
export function runtimeLabel(state, nowMs = Date.now()) {
  const start = Date.parse(state.createdAt || "");
  if (!Number.isFinite(start)) return "";
  const end = state.finishedAt && !isAwaitingApproval(state.status) ? Date.parse(state.finishedAt) : nowMs;
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  const text = seconds >= 60 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
  if (isAwaitingApproval(state.status)) return t("bgAwaitingApproval", { time: text });
  return t(state.finishedAt ? "bgFinished" : "bgRuntime", { time: text });
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function buildLogText(state) {
  const sections = [];
  for (const step of state.steps || []) {
    const header = [step.title || t("bgStepFallback"), step.branch ? `(${step.branch}${step.commitSha ? " @ " + step.commitSha : ""})` : (step.commitSha ? `(${step.commitSha})` : "")].filter(Boolean).join(" ");
    if (step.lines?.length) sections.push(`$ ${header}\n${step.lines.map(stripAnsi).join("\n")}`);
  }
  if (!sections.length && state.lines?.length) sections.push(state.lines.map(stripAnsi).join("\n"));
  if (state.systemLogs?.length) sections.push(`--- 系统备注 ---\n${state.systemLogs.map(stripAnsi).join("\n")}`);
  return sections.join("\n\n");
}
function patchSummaryNode(node, state, { onStop, nowMs = Date.now() } = {}) {
  const info = formatWorkSummaryText(state, nowMs);
  node.dataset.state = info.running ? "running" : "done";
  const line = node._summaryLine || node.querySelector?.(".work-summary-line");
  if (!line) return node;
  const textEl = node._summaryText || line.querySelector?.(".work-summary-text");
  if (textEl) textEl.textContent = info.label;
  let diffEl = node._summaryDiff || line.querySelector?.(".work-summary-diff");
  if (info.diff.hasDiff && (info.diff.additions > 0 || info.diff.deletions > 0)) {
    if (!diffEl) { diffEl = el("span", "work-summary-diff"); line.append(diffEl); node._summaryDiff = diffEl; }
    diffEl.replaceChildren(el("span", "diff-add", `+${info.diff.additions}`), el("span", "diff-del", `-${info.diff.deletions}`));
  } else if (diffEl) { diffEl.remove?.(); node._summaryDiff = null; }
  const existingStop = line.querySelector?.(".work-summary-stop");
  if (info.running && typeof onStop === "function") {
    if (!existingStop) {
      const stopBtn = el("button", "work-summary-stop", t("bgStopBtn"));
      stopBtn.type = "button";
      stopBtn.addEventListener("click", (ev) => { ev.preventDefault?.(); ev.stopPropagation?.(); stopBtn.disabled = true; onStop(); });
      line.append(stopBtn);
    }
  } else existingStop?.remove?.();
  const panel = node._summaryPanel || node.querySelector?.(".work-summary-panel");
  if (panel) {
    const list = el("ul", "work-summary-steps");
    for (const step of state.steps || []) {
      const li = el("li", "work-summary-step");
      li.dataset.state = step.status || "pending";
      li.dataset.callId = step.toolCallId || "";
      li.append(el("span", "work-summary-dot"), el("span", "work-summary-step-title", stripAnsi(step.title || t("bgStepFallback"))), el("span", "work-summary-step-meta", formatTaskStepMeta(step, nowMs)));
      list.append(li);
    }
    const children = [list];
    const logText = buildLogText(state);
    if (logText) children.push(el("pre", "work-summary-log", logText));
    for (const step of state.steps || []) {
      if (step.url) {
        const a = el("a", "work-summary-link", step.url);
        a.href = step.url; a.target = "_blank"; a.rel = "noopener noreferrer";
        children.push(a);
      }
    }
    panel.replaceChildren(...children);
  }
  return node;
}
export function renderWorkSummary(state, { onStop, open = false, nowMs = Date.now() } = {}) {
  const details = el("details", "work-summary");
  details.open = Boolean(open);
  const summary = el("summary", "work-summary-line");
  const chevron = el("span", "work-summary-chevron", ">");
  const textEl = el("span", "work-summary-text", "");
  summary.append(chevron, textEl);
  const panel = el("div", "work-summary-panel");
  details.append(summary, panel);
  details._summaryLine = summary;
  details._summaryText = textEl;
  details._summaryPanel = panel;
  return patchSummaryNode(details, state, { onStop, nowMs });
}
export function createWorkSummary({ api, getRepo, onTaskEvent, onListChanged, EventSourceImpl = globalThis.EventSource } = {}) {
  const states = new Map(), hosts = new Map(), openState = new Map();
  let timer = null;
  const hasActiveWork = () => { for (const s of states.values()) if (s.steps.some((st) => st.status === "in_progress")) return true; return false; };
  function stopTimerIfIdle() { if (timer && !hasActiveWork()) { clearInterval(timer); timer = null; } }
  function renderHost(taskId) {
    const host = hosts.get(taskId), state = states.get(taskId);
    if (!host || !state) return;
    if (!state.steps.length) { host.hidden = true; return; }
    host.hidden = false;
    const isRunning = isPanelRunning(state.status, state.deployStatus, state.lastTurnStatus);
    const onStop = isRunning && api?.cancel ? () => api.cancel(taskId, state.repo).then(() => {
      applyTaskSummary(state, { status: "CANCELLED", updatedAt: new Date().toISOString() });
      streams.close?.(taskId); renderHost(taskId); stopTimerIfIdle(); onListChanged?.();
    }).catch(() => {}) : null;
    patchSummaryNode(host, state, { onStop });
  }
  function ensureTimer() {
    if (timer || typeof setInterval !== "function" || !hasActiveWork()) return;
    timer = setInterval(() => {
      if (!hasActiveWork()) { stopTimerIfIdle(); return; }
      for (const [taskId, state] of states) {
        if (!state.steps.some((s) => s.status === "in_progress")) continue;
        const host = hosts.get(taskId);
        if (host) {
          const info = formatWorkSummaryText(state);
          const textEl = host._summaryText || host.querySelector?.(".work-summary-text");
          if (textEl) textEl.textContent = info.label;
        }
      }
    }, 1000);
    timer.unref?.();
  }
  const streams = createTaskStreams({
    urlFor: (taskId, repo) => api.taskEventsUrl(taskId, repo),
    EventSourceImpl,
    onEvent: (taskId, event) => receiveEvent(taskId, event),
    onEnd: (taskId) => { const state = states.get(taskId); if (state) { applyTaskSummary(state, { updatedAt: new Date().toISOString() }); renderHost(taskId); stopTimerIfIdle(); } onListChanged?.(); },
  });
  function receiveEvent(taskId, event) {
    const state = states.get(taskId);
    if (!acceptTaskEvent(state, event)) return;
    if (REFRESH_TYPES.has(event.type)) onTaskEvent?.(taskId, state.repo, event);
    renderHost(taskId);
    if (state.steps.some((s) => s.status === "in_progress")) ensureTimer(); else stopTimerIfIdle();
  }
  function resetTurn(taskId) {
    const state = states.get(taskId);
    if (state) {
      state.steps = []; state.lines = []; state.systemLogs = []; state.streamWarning = null;
      state.execCommandCounts = {}; state.startedCommandKeys = {}; state.seenLogBatches = new Set();
      state.turnStartedAt = null; state.turnFinishedAt = null; state.finishedAt = null;
    }
    openState.delete(taskId); hosts.delete(taskId); stopTimerIfIdle();
  }
  function mount(taskId, hostEl) { if (!taskId || !hostEl) return null; hosts.set(taskId, hostEl); renderHost(taskId); return hostEl; }
  function createHost(taskId) {
    const state = states.get(taskId) || { steps: [] };
    const host = renderWorkSummary(state, { open: Boolean(openState.get(taskId)) });
    host.hidden = !state.steps?.length;
    host.addEventListener?.("toggle", () => openState.set(taskId, Boolean(host.open)));
    mount(taskId, host);
    return host;
  }
  function track(summary, { resubscribe = false, subscribe = true } = {}) {
    if (!summary?.taskId || !summary.repo) return null;
    if (!states.has(summary.taskId)) states.set(summary.taskId, createTaskState(summary));
    else applyTaskSummary(states.get(summary.taskId), summary);
    if (subscribe && api?.taskEventsUrl) streams.open(summary.taskId, summary.repo, { restart: resubscribe });
    renderHost(summary.taskId);
    if (states.get(summary.taskId).steps.some((s) => s.status === "in_progress")) ensureTimer(); else stopTimerIfIdle();
    return states.get(summary.taskId);
  }
  function refresh(summary, { resubscribe = false } = {}) {
    if (!summary?.taskId || !summary.repo) return;
    if (!states.has(summary.taskId)) { track(summary, { resubscribe }); return; }
    applyTaskSummary(states.get(summary.taskId), summary);
    if (resubscribe && api?.taskEventsUrl) streams.open(summary.taskId, summary.repo, { restart: true });
    renderHost(summary.taskId);
    stopTimerIfIdle();
  }
  async function clearFinishedTasks(repo) {
    const target = repo || getRepo?.() || "";
    if (!target || !api?.clearFinishedTasks) return { deleted: 0 };
    const result = await api.clearFinishedTasks(target);
    for (const [id, s] of states) {
      if (s.repo === target && isPanelFinished(s.status, s.deployStatus, s.lastTurnStatus)) { streams.close?.(id); states.delete(id); hosts.delete(id); openState.delete(id); }
    }
    stopTimerIfIdle(); onListChanged?.();
    return result;
  }
  return {
    track, refresh, event: receiveEvent, resetTurn, mount, createHost, clearFinishedTasks, clearLabel: () => t("bgClearFinishedBtn"),
    has: (taskId) => states.has(taskId), state: (taskId) => states.get(taskId),
    hasWork: (taskId) => Boolean(states.get(taskId)?.steps?.length),
    close: (taskId) => streams.close?.(taskId), discover: async () => {},
  };
}
