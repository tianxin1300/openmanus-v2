// Devin-style inline bubble action cards: no floating panel, no raw terminal dump.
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
const isAwaitingApproval = (status) => status === "AWAITING_APPROVAL";
const CARD_LABELS = { command: "命令", file: "文件", test: "测试", commit: "提交" };
const CI_LABELS = {
  pending: "进行中", queued: "排队中", in_progress: "进行中", completed: "已完成",
  success: "已通过", failure: "未通过", cancelled: "已取消", timed_out: "已超时",
  skipped: "已跳过", failed: "失败", unconfirmed: "未确认",
};
const TEST_CMD_RE = /\b(?:npm\s+(?:run\s+)?test|node\s+--test|pytest|vitest|jest|check:lines|scan:secrets|cargo\s+test|go\s+test)\b/i;
const COMMIT_CMD_RE = /\bgit\s+(?:commit|push|merge|tag|rebase|cherry-pick)\b/i;
const FILE_TOOL_RE = /^(?:workspace_edit|workspace_delete|create_file|patch_file|delete_file|update_file|write_file|edit_file)$/i;
const COMMIT_TOOL_RE = /^(?:create_commit|commit_files|push_files|create_pr|merge_pr|close_pr|create_branch|delete_branch|update_ref|deploy)$/i;
const TEST_TOOL_RE = /^(?:get_check_runs|list_check_runs|get_run|list_runs|list_run_jobs|get_job_logs)$/i;
const locCi = (s) => CI_LABELS[String(s || "").toLowerCase()] || "处理中";
const isPanelFinished = (status, deployStatus = null, lastTurnStatus = null) =>
  (status === "CHAT" && Boolean(lastTurnStatus && lastTurnStatus !== "pending")) ||
  (isTerminalStatus(status) && !isAwaitingApproval(status) && deployStatus !== "pending");
const isPanelRunning = (status, deployStatus = null, lastTurnStatus = null) =>
  !isPanelFinished(status, deployStatus, lastTurnStatus) && !isAwaitingApproval(status);

export const stripAnsi = (value) => String(value ?? "").replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "");

export function classifyCardKind({ type = "", tool = "", command = "", kind = "" } = {}) {
  if (kind === "command" || kind === "file" || kind === "test" || kind === "commit") return kind;
  if (type === "ci") return "test";
  if (type === "deploy") return "commit";
  if (FILE_TOOL_RE.test(tool)) return "file";
  if (COMMIT_TOOL_RE.test(tool) || COMMIT_CMD_RE.test(command)) return "commit";
  if (TEST_CMD_RE.test(command) || TEST_TOOL_RE.test(tool)) return "test";
  return "command";
}

function pushLines(target, lines) {
  for (const raw of lines) {
    const clean = stripAnsi(raw);
    if (clean !== "") target.push(clean);
  }
  if (target.length > MAX_LINES) target.splice(0, target.length - MAX_LINES);
}

function extractShortSummary(lines = [], kind = "command") {
  const clean = lines.map(stripAnsi).map((l) => l.trim()).filter((l) => l && !l.startsWith("$ "));
  if (!clean.length) return "";
  return (kind === "command" ? clean.slice(-3) : kind === "test" ? clean.slice(-2) : clean.slice(0, 3)).join("\n").slice(0, 260);
}

function parseJsonSafe(raw) {
  if (raw && typeof raw === "object") return raw;
  try { return JSON.parse(String(raw || "")); } catch { return null; }
}

function finalizeRunningCards(state, endMs) {
  const failed = state.status === "FAILED" || state.status === "TIMED_OUT";
  for (const s of state.steps) {
    if (s.status !== "in_progress") continue;
    s.status = failed ? "failed" : "completed";
    s.finishedAt = endMs;
    if (s.durationMs === null && s.startedAt) s.durationMs = Math.max(0, endMs - s.startedAt);
  }
}

function upsertCard(state, key, patch) {
  let step = state.steps.find((item) => item.key === key);
  if (!step) {
    step = {
      key, kind: patch.kind || "command", title: "", status: "pending",
      durationMs: null, startedAt: patch.startedAt || Date.now(), finishedAt: null,
      summary: "", lines: [], systemNotes: [], branch: "", commitSha: "", path: "",
      additions: null, deletions: null, url: null, exitCode: undefined,
    };
    state.steps.push(step);
  }
  Object.assign(step, patch);
  if (step.status === "completed" || step.status === "failed") {
    if (!step.finishedAt) step.finishedAt = Date.now();
    if (step.durationMs === null && step.startedAt) step.durationMs = Math.max(0, step.finishedAt - step.startedAt);
  }
  return step;
}

export function createAssistantStream({ container, createElement } = {}) {
  let bubble = null, bodyEl = null, cardsHost = null, text = "";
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
  function attachCards(host) {
    if (!host) return;
    ensureBubble();
    if (cardsHost !== host && bubble) {
      cardsHost = host;
      if (bodyEl?.before) bodyEl.before(host);
      else if (bubble.prepend) bubble.prepend(host);
      else bubble.append?.(host);
    }
  }
  function finish({ keepCards = false } = {}) {
    if (!bubble) { cardsHost = null; text = ""; return null; }
    if (keepCards && cardsHost) {
      bubble.classList?.remove?.("streaming");
      const saved = cardsHost;
      bubble = null; bodyEl = null; cardsHost = null; text = "";
      return saved;
    }
    bubble.remove?.();
    bubble = null; bodyEl = null; cardsHost = null; text = "";
    return null;
  }
  return { begin, append, ensureBubble, attachCards, getCardsHost: () => cardsHost, getText: () => text, finish, bubble: () => bubble };
}

export function createTaskState(summary = {}) {
  const state = {
    taskId: summary.taskId, repo: summary.repo,
    title: summary.customTitle || summary.instruction || "",
    status: summary.status || "", deployStatus: summary.deployStatus || null,
    lastTurnStatus: summary.lastTurnStatus || null,
    createdAt: summary.createdAt || null, finishedAt: null,
    lastSeq: 0, execCommandCounts: {}, startedCommandKeys: {}, toolMountCount: null,
    steps: [], lines: [], systemLogs: [], streamWarning: null, streamingText: "",
  };
  return summary.streamWarning ? applyTaskSummary(state, { streamWarning: summary.streamWarning }) : state;
}

export function reduceTaskEvent(state, event) {
  if (!event || event.seq <= state.lastSeq) return state;
  state.lastSeq = event.seq;
  const data = event.data || {}, call = data.toolCallId || "", atMs = Date.parse(event.at || "") || Date.now();
  if (event.type === "exec.started") {
    const commands = Array.isArray(data.commands) ? data.commands : [];
    state.execCommandCounts[call] = commands.length;
    const cmdText = commands.join(" && ");
    upsertCard(state, commands.length === 1 ? "cmd:" + call + ":0" : "exec:" + call, {
      kind: classifyCardKind({ type: "exec", command: cmdText }), title: cmdText, status: "in_progress", startedAt: atMs,
    });
  } else if (event.type === "command.started") {
    const key = "cmd:" + call + ":" + (data.index ?? 0), cmd = String(data.command || "");
    upsertCard(state, key, { kind: classifyCardKind({ type: "command", command: cmd }), title: cmd, status: "in_progress", startedAt: atMs });
    if (!state.startedCommandKeys[key]) { pushLines(state.lines, ["$ " + cmd]); state.startedCommandKeys[key] = true; }
  } else if (event.type === "output") {
    const rawLines = Array.isArray(data.lines) ? data.lines : [];
    const card = state.steps.find((item) => item.key === "cmd:" + call + ":" + (data.index ?? 0))
      || state.steps.find((item) => item.key === "exec:" + call)
      || state.steps.find((item) => item.key === "tool:" + call);
    if (card) { pushLines(card.lines, rawLines); card.summary = extractShortSummary(card.lines, card.kind); }
    pushLines(state.lines, rawLines);
  } else if (event.type === "command.finished") {
    const card = upsertCard(state, "cmd:" + call + ":" + (data.index ?? 0), {
      status: data.exitCode === 0 && !data.timedOut ? "completed" : "failed",
      exitCode: data.exitCode, durationMs: data.durationMs ?? null, finishedAt: atMs,
    });
    if (!card.summary && card.lines.length) card.summary = extractShortSummary(card.lines, card.kind);
  } else if (event.type === "exec.finished") {
    const key = state.execCommandCounts?.[call] === 1 ? "cmd:" + call + ":0" : "exec:" + call;
    const patch = { status: data.status === "completed" ? "completed" : "failed", durationMs: data.durationMs ?? null, finishedAt: atMs };
    if (data.afterSha) patch.commitSha = String(data.afterSha).slice(0, 8);
    if (data.runUrl) patch.url = data.runUrl;
    const card = upsertCard(state, key, patch);
    if (Array.isArray(data.changedPaths) && data.changedPaths.length && !card.summary) card.summary = data.changedPaths.join(", ");
  } else if (event.type === "stream.warning") {
    // Warnings NEVER escalate into failed action cards; fold into systemLogs only.
    const msg = stripAnsi(data.message || "日志推送已回退到最终结果兜底。");
    state.streamWarning = msg; pushLines(state.systemLogs, [msg]);
  } else if (event.type === "status") {
    state.status = data.to || state.status;
    state.finishedAt = isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus) ? (event.at || new Date().toISOString()) : null;
    if (state.finishedAt) finalizeRunningCards(state, atMs);
  } else if (event.type === "step") {
    upsertCard(state, "step:" + data.id, { kind: classifyCardKind({ kind: data.kind || "step" }), title: data.title || t("bgStepFallback"), status: data.status || "pending", durationMs: data.durationMs ?? null, startedAt: atMs });
  } else if (event.type === "ci" || event.type === "deploy") {
    const done = data.status === "completed" && (data.conclusion || "success") === "success";
    if (event.type === "deploy") {
      state.deployStatus = data.status || state.deployStatus;
      if (state.deployStatus === "pending") state.finishedAt = null;
      else if (isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus)) state.finishedAt = event.at || state.finishedAt || new Date().toISOString();
    }
    upsertCard(state, event.type, {
      kind: event.type === "ci" ? "test" : "commit",
      title: t(event.type === "ci" ? "bgCi" : "bgDeploy", { status: locCi(data.conclusion || data.status) }),
      status: data.status === "pending" ? "in_progress" : done ? "completed" : "failed",
      url: data.runUrl || null, finishedAt: data.status === "pending" ? null : atMs,
    });
  } else if (event.type === "tool.mounted") {
    state.toolMountCount = Number(data.count) || 0;
  } else if (event.type === "tool.mount.failed") {
    const label = stripAnsi(data.message || "工具清单拉取失败，工具未挂载。");
    pushLines(state.systemLogs, [label]); state.streamWarning = label;
  } else if (event.type === "tool.call.started") {
    const tool = String(data.tool || "tool");
    if (tool === "workspace_exec") return state;
    const args = parseJsonSafe(data.args);
    const path = args?.path || data.target?.path || "", branch = args?.branch || data.target?.branch || "";
    const kind = classifyCardKind({ tool, command: args?.command || "" });
    const title = path ? `${tool} · ${path}` : branch ? `${tool} · ${branch}` : tool;
    const card = upsertCard(state, "tool:" + (call || event.seq), { kind, title, status: "in_progress", startedAt: atMs, path, branch });
    if (data.args) pushLines(card.lines, [String(data.args)]);
  } else if (event.type === "tool.call.finished") {
    const tool = String(data.tool || "tool");
    if (tool === "workspace_exec") return state;
    const ok = Boolean(data.ok), rawTxt = ok ? (data.result || "已完成") : (data.error || "执行失败");
    const parsed = parseJsonSafe(data.result), key = "tool:" + (call || event.seq);
    const existing = state.steps.find((item) => item.key === key);
    const patch = { kind: existing?.kind || classifyCardKind({ tool }), status: ok ? "completed" : "failed", finishedAt: atMs };
    if (parsed?.after_sha || parsed?.sha || parsed?.commit_sha) patch.commitSha = String(parsed.after_sha || parsed.sha || parsed.commit_sha).slice(0, 8);
    if (parsed?.branch) patch.branch = String(parsed.branch);
    if (typeof parsed?.additions === "number") patch.additions = parsed.additions;
    if (typeof parsed?.deletions === "number") patch.deletions = parsed.deletions;
    if (data.target?.path && !existing?.path) patch.path = data.target.path;
    const card = upsertCard(state, key, patch);
    if (!card.title) card.title = tool;
    pushLines(card.lines, [String(rawTxt).slice(0, 1200)]);
    const parts = [];
    if (card.branch) parts.push(card.branch + (card.commitSha ? " @ " + card.commitSha : ""));
    else if (card.commitSha) parts.push(card.commitSha);
    if (card.additions !== null || card.deletions !== null) parts.push(`+${card.additions ?? 0} / -${card.deletions ?? 0}`);
    card.summary = parts.length ? parts.join(" · ") : extractShortSummary(card.lines, card.kind);
  } else if (event.type === "tool.approval.requested" || event.type === "tool.approval.approved" || event.type === "tool.approval.rejected") {
    const tag = event.type.endsWith("requested") ? "等待批准" : event.type.endsWith("approved") ? "已批准" : "已拒绝";
    const status = event.type.endsWith("requested") ? "in_progress" : event.type.endsWith("approved") ? "completed" : "failed";
    upsertCard(state, "approval:" + (call || event.seq), { kind: "commit", title: `[${tag}] ${data.tool || data.command || "写操作"}`, status, startedAt: atMs });
  } else if (event.type === "assistant.delta") {
    state.streamingText = (state.streamingText || "") + String(data.text || "");
  } else if (event.type === "task.spawned") {
    upsertCard(state, "spawn:" + event.seq, { kind: "command", title: "子任务 " + String(data.spawnedTaskId || "").slice(0, 12), status: "completed", finishedAt: atMs });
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
    pushLines(state.systemLogs, [state.streamWarning]);
  }
  if (isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus)) {
    state.finishedAt = state.finishedAt || summary.updatedAt || new Date().toISOString();
    finalizeRunningCards(state, Date.parse(state.finishedAt) || Date.now());
  } else {
    state.finishedAt = null;
  }
  return state;
}

export function formatTaskStepMeta(step = {}, nowMs = Date.now()) {
  const exit = step.exitCode !== undefined && step.exitCode !== 0 ? t("bgExit", { code: step.exitCode }) : "";
  const dur = Number.isFinite(step.durationMs) && step.durationMs > 0
    ? formatStepDuration(step.durationMs)
    : (step.status === "in_progress" && Number.isFinite(step.startedAt) ? Math.max(0, Math.round((nowMs - step.startedAt) / 1000)) + "s" : "");
  return [exit, dur].filter(Boolean).join(" · ");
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

export function renderActionCard(step, { onStop, systemLogs = [] } = {}) {
  const card = el("article", "action-card");
  card.dataset.kind = step.kind || "command";
  card.dataset.state = step.status || "pending";
  card.dataset.key = step.key || "";
  const head = el("div", "action-card-head");
  head.append(el("span", "action-card-dot"), el("span", "action-card-kind", CARD_LABELS[step.kind] || "动作"), el("span", "action-card-title", stripAnsi(step.title || t("bgStepFallback"))), el("span", "action-card-meta", formatTaskStepMeta(step)));
  if (step.status === "in_progress" && typeof onStop === "function") {
    const stopBtn = el("button", "action-card-stop", t("bgStopBtn"));
    stopBtn.type = "button";
    stopBtn.addEventListener("click", () => { stopBtn.disabled = true; onStop(); });
    head.append(stopBtn);
  }
  card.append(head);
  if (step.summary) card.append(el("p", "action-card-summary", stripAnsi(step.summary)));
  const logLines = [...(step.lines || []), ...(step.systemNotes || [])];
  if (logLines.length || systemLogs.length || step.url) {
    const details = el("details", "action-card-log");
    details.open = false;
    details.append(el("summary", "", "查看完整日志"));
    const bodyText = [...logLines, ...(systemLogs.length ? ["--- 系统备注 ---", ...systemLogs] : [])].map(stripAnsi).join("\n");
    if (bodyText) details.append(el("pre", "action-card-log-body", bodyText));
    if (step.url) {
      const link = el("a", "action-card-sysnote", step.url);
      link.href = step.url; link.target = "_blank"; link.rel = "noopener noreferrer";
      details.append(link);
    }
    card.append(details);
  }
  return card;
}

export function createInlineActionCards({ api, getRepo, onTaskEvent, onListChanged, EventSourceImpl = globalThis.EventSource } = {}) {
  const states = new Map(), hosts = new Map();
  let timer = null;
  function renderHost(taskId) {
    const host = hosts.get(taskId), state = states.get(taskId);
    if (!host || !state) return;
    if (!state.steps.length) { host.hidden = true; host.replaceChildren(); return; }
    host.hidden = false;
    const isRunning = isPanelRunning(state.status, state.deployStatus, state.lastTurnStatus);
    const onStop = isRunning && api?.cancel ? () => api.cancel(taskId, state.repo).then(() => {
      applyTaskSummary(state, { status: "CANCELLED", updatedAt: new Date().toISOString() });
      streams.close?.(taskId); renderHost(taskId); onListChanged?.();
    }).catch(() => {}) : null;
    host.replaceChildren(...state.steps.map((step, idx) => renderActionCard(step, { onStop: idx === state.steps.length - 1 ? onStop : null, systemLogs: idx === state.steps.length - 1 ? state.systemLogs : [] })));
  }
  function hasActiveCards() { for (const s of states.values()) if (s.steps.some((st) => st.status === "in_progress")) return true; return false; }
  function stopTimerIfIdle() { if (timer && !hasActiveCards()) { clearInterval(timer); timer = null; } }
  function ensureTimer() {
    if (timer || typeof setInterval !== "function" || !hasActiveCards()) return;
    timer = setInterval(() => {
      if (!hasActiveCards()) { stopTimerIfIdle(); return; }
      for (const [taskId, state] of states) {
        if (!state.steps.some((s) => s.status === "in_progress")) continue;
        const host = hosts.get(taskId);
        for (const card of host?.children || []) {
          const step = state.steps.find((s) => s.key === card.dataset?.key);
          const meta = card.querySelector?.(".action-card-meta");
          if (step && meta) meta.textContent = formatTaskStepMeta(step);
        }
      }
    }, 1000);
    timer.unref?.();
  }
  const streams = createTaskStreams({
    urlFor: (taskId, repo) => api.taskEventsUrl(taskId, repo),
    EventSourceImpl,
    onEvent: (taskId, event) => receiveEvent(taskId, event),
    onEnd: (taskId) => { const state = states.get(taskId); if (state) { applyTaskSummary(state, { updatedAt: new Date().toISOString() }); renderHost(taskId); } onListChanged?.(); },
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
    if (state) { state.steps = []; state.systemLogs = []; state.streamWarning = null; }
    hosts.delete(taskId); stopTimerIfIdle();
  }
  function mount(taskId, hostEl) { if (!taskId || !hostEl) return null; hosts.set(taskId, hostEl); renderHost(taskId); return hostEl; }
  function createHost(taskId) { const host = el("div", "action-cards"); host.hidden = true; mount(taskId, host); return host; }
  function track(summary, { resubscribe = false, subscribe = true } = {}) {
    if (!summary?.taskId || !summary.repo) return null;
    if (!states.has(summary.taskId)) states.set(summary.taskId, createTaskState(summary));
    else applyTaskSummary(states.get(summary.taskId), summary);
    if (subscribe && api?.taskEventsUrl) streams.open(summary.taskId, summary.repo, { restart: resubscribe });
    renderHost(summary.taskId);
    if (states.get(summary.taskId).steps.some((s) => s.status === "in_progress")) ensureTimer();
    return states.get(summary.taskId);
  }
  function refresh(summary, { resubscribe = false } = {}) {
    if (!summary?.taskId || !summary.repo) return;
    if (!states.has(summary.taskId)) { track(summary, { resubscribe }); return; }
    applyTaskSummary(states.get(summary.taskId), summary);
    if (resubscribe && api?.taskEventsUrl) streams.open(summary.taskId, summary.repo, { restart: true });
    renderHost(summary.taskId);
  }
  async function clearFinishedTasks(repo) {
    const target = repo || getRepo?.() || "";
    if (!target || !api?.clearFinishedTasks) return { deleted: 0 };
    const result = await api.clearFinishedTasks(target);
    for (const [id, s] of states) {
      if (s.repo === target && isPanelFinished(s.status, s.deployStatus, s.lastTurnStatus)) { streams.close?.(id); states.delete(id); hosts.delete(id); }
    }
    onListChanged?.();
    return result;
  }
  return {
    track, refresh, event: receiveEvent, resetTurn, mount, createHost, clearFinishedTasks, clearLabel: () => t("bgClearFinishedBtn"),
    has: (taskId) => states.has(taskId), state: (taskId) => states.get(taskId),
    hasCards: (taskId) => Boolean(states.get(taskId)?.steps?.length),
    close: (taskId) => streams.close?.(taskId), discover: async () => {},
  };
}
