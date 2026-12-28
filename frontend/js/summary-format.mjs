// Pure formatting for the single-line work summary: action labels, the
// per-turn duration line, and file-diff aggregation. Split out of
// task-panel.mjs (500-line budget); task-panel re-exports these names.
import { t } from "./i18n.mjs";
import { formatStepDuration } from "./progress.mjs";

export const isAwaitingApproval = (status) => status === "AWAITING_APPROVAL";
// Chat turns park as chatTurnState awaiting_approval with status CHAT;
// both shapes are waiting, and waiting never counts as work time.
// Mutually exclusive states (14:30 frozen 正在工作+等待批准 two
// lines): an active/terminal chatTurnState wins over a stale
// awaitingSinceMs left by an earlier park.
export const stateAwaitingApproval = (state) => state?.chatTurnState === "awaiting_approval"
  || (!state?.chatTurnState && (isAwaitingApproval(state?.status) || Number.isFinite(state?.awaitingSinceMs)));
export const stripAnsi = (value) => String(value ?? "").replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "");
const READ_TOOL_RE = /^(?:read_file|get_file|get_file_contents|view_file|cat_file|list_directory|list_files)$/i, SEARCH_TOOL_RE = /^(?:search(?:_.*)?|find_files|grep)$/i, EDIT_TOOL_RE = /^(?:write_file|create_file|update_file|patch_file|edit_file|workspace_edit)$/i;
export function classifyActionKind({ type = "", tool = "", command = "", kind = "" } = {}) {
  if (["thought", "command", "read", "search", "edit", "mcp"].includes(kind)) return kind;
  if (type === "thought") return "thought";
  if (type === "exec.started" || type === "command.started" || type === "command.finished" || command) return "command";
  if (READ_TOOL_RE.test(tool)) return "read"; if (SEARCH_TOOL_RE.test(tool)) return "search"; if (EDIT_TOOL_RE.test(tool)) return "edit";
  return tool ? "mcp" : "command";
}
// Event kind taxonomy (segment 3): server events carry kind
// (plan/action/result/model/system); legacy stored events without
// kind are inferred from type here, read-only — no dual write.
export const EVENT_KINDS = ["plan", "action", "result", "model", "system"];
const ACTION_EVENT_TYPES = new Set(["tool.call.started", "exec.started", "command.started", "tool.approval.requested"]);
const RESULT_EVENT_TYPES = new Set(["tool.call.finished", "exec.finished", "command.finished", "output", "tool.call.deduplicated", "tool.approval.approved", "tool.approval.rejected", "tool.approval.resolved", "ci", "deploy"]);
export function eventKindOf(event = {}) {
  if (EVENT_KINDS.includes(event.kind)) return event.kind;
  if (event.type === "assistant.delta") return "model";
  if (event.type === "turn.stage") return event.data?.stage === "model_generating" ? "plan" : "system";
  if (ACTION_EVENT_TYPES.has(event.type)) return "action";
  if (RESULT_EVENT_TYPES.has(event.type)) return "result";
  return "system";
}
export const TIMELINE_KIND_LABELS = { plan: "计划", action: "动作", result: "结果", model: "模型", system: "系统" };
export function timelineKindLabel(kind) { return TIMELINE_KIND_LABELS[kind] || TIMELINE_KIND_LABELS.system; }
// Legacy/hydrated Thought rows with no content or a 0ms duration are
// noise: never rendered, never counted as the current action.
export function isNoiseThoughtStep(step = {}) {
  if (step.kind !== "thought") return false;
  const ms = Number(step.durationMs);
  return !stripAnsi(step.title || "").trim() || !Number.isFinite(ms) || ms <= 0;
}
export function formatActionLabel(step = {}) {
  const title = stripAnsi(step.title || "").trim();
  const path = stripAnsi(step.path || "").trim(), query = stripAnsi(step.query || "").trim();
  const tool = stripAnsi(step.tool || "").trim(), branch = stripAnsi(step.branch || "").trim();
  const kind = step.kind || "";
  // Thought duration is only ever shown from a real durationMs; never invent 1s.
  if (kind === "thought") { const ms = Number(step.durationMs); return Number.isFinite(ms) && ms > 0 ? `Thought for ${Math.max(1, Math.round(ms / 1000))}s` : "Thought"; }
  if (kind === "command") return title ? `Ran ${title}` : "Ran command";
  if (kind === "read") return `Read ${path || title || "file"}`;
  if (kind === "search") return `Searched ${query || title || "query"}`;
  if (kind === "edit") { const diff = (typeof step.additions === "number" || typeof step.deletions === "number") ? ` +${step.additions ?? 0} -${step.deletions ?? 0}` : ""; return `Edited ${path || title || "file"}${diff}`; }
  if (kind === "mcp" && tool) return `Called ${tool} on MCP${path ? " · " + path : branch ? " · " + branch : ""}`;
  return title || t("bgStepFallback");
}
export function formatWorkDuration(seconds) { const s = Math.max(0, Math.round(Number(seconds) || 0)); return s >= 60 ? `${Math.floor(s / 60)}分${s % 60}秒` : `${s}秒`; }
// One duration truth: the server's workDurationMs at finish, ticking
// from the server's activeMs anchor while running. Client send/click
// times never enter the calculation; legacy states without server
// timing fall back to the event-derived estimate below.
export function serverWorkMs(state, nowMs = Date.now()) {
  if (Number.isFinite(state?.serverWorkDurationMs) && (state?.frozen || state?.finishedAt)) return Math.max(0, state.serverWorkDurationMs);
  if (Number.isFinite(state?.serverActiveMs) && Number.isFinite(state?.timingAnchorMs)) {
    return Math.max(0, state.serverActiveMs + (stateAwaitingApproval(state) ? 0 : Math.max(0, nowMs - state.timingAnchorMs)));
  }
  return null;
}
export function aggregateFileDiff(state) {
  // Task-level diff (summary.diff) is authoritative when present; summing
  // step stats on top of it would double-count the same file edits.
  if (state?.diffStats?.hasDiff) return state.diffStats;
  let additions = 0, deletions = 0, hasDiff = false;
  for (const step of state?.steps || []) { if (typeof step.additions === "number" && step.additions >= 0) { additions += step.additions; hasDiff = true; } if (typeof step.deletions === "number" && step.deletions >= 0) { deletions += step.deletions; hasDiff = true; } }
  return { additions, deletions, hasDiff };
}
export function diffStatsOf(summary = {}) {
  let additions = 0, deletions = 0, hasDiff = false;
  const add = (a, d) => { if (typeof a === "number" && a >= 0) { additions += a; hasDiff = true; } if (typeof d === "number" && d >= 0) { deletions += d; hasDiff = true; } };
  if (Array.isArray(summary.diff)) for (const f of summary.diff) add(f?.additions, f?.deletions);
  add(summary.additions, summary.deletions);
  return hasDiff ? { additions, deletions, hasDiff } : null;
}
// The legacy bucket (turn-less history that cannot be attributed to a
// turn) is labelled as history and never timed: its events may span
// the whole conversation, so any duration would be a lie.
export function legacySummaryLabel(state) {
  const actions = (state?.steps || []).filter((step) => step.toolCallId).length || (state?.steps || []).length;
  return `历史记录 · ${actions} 个动作`;
}
// One turn's line: the timer starts at THIS turn's start (resetTurn time,
// else the turn's first step) and only counts this turn's steps. It never
// falls back to the conversation's createdAt. A frozen (historical,
// non-current) turn ends at its last event and never reads nowMs, so
// its label cannot grow while the conversation sits open.
export function formatWorkSummaryText(state, nowMs = Date.now()) {
  if (state?.legacy) return { label: legacySummaryLabel(state), diff: { additions: 0, deletions: 0, hasDiff: false }, diffText: "", running: false };
  const firstStepMs = (state?.steps || []).reduce((m, st) => (Number.isFinite(st.startedAt) && st.startedAt < m ? st.startedAt : m), Infinity);
  let startMs = Number.isFinite(state?.turnStartedAt) ? state.turnStartedAt : (Number.isFinite(firstStepMs) ? firstStepMs : nowMs);
  if (Number.isFinite(state?._turnOriginMs) && startMs < state._turnOriginMs - ORIGIN_TOLERANCE_MS) startMs = state._turnOriginMs;
  const awaiting = stateAwaitingApproval(state);
  const done = Boolean(state?.frozen || (state?.finishedAt && !awaiting));
  const rawEnd = done ? (Number.isFinite(state?.turnFinishedAt) ? state.turnFinishedAt : (Date.parse(state.finishedAt || "") || startMs)) : nowMs;
  const endMs = Math.max(startMs, rawEnd);
  // Work time excludes every approval wait: settled intervals in
  // timerPausedMs plus the current open wait (awaitingSinceMs..now).
  const openWaitMs = awaiting && Number.isFinite(state?.awaitingSinceMs) ? Math.max(0, nowMs - state.awaitingSinceMs) : 0;
  const pausedMs = (Number(state?.timerPausedMs) || 0) + openWaitMs;
  const serverMs = serverWorkMs(state, nowMs);
  const dur = formatWorkDuration((serverMs !== null ? serverMs : Math.max(0, endMs - startMs - pausedMs)) / 1000);
  const diff = aggregateFileDiff(state);
  const diffText = diff.hasDiff && (diff.additions > 0 || diff.deletions > 0) ? ` +${diff.additions} -${diff.deletions}` : "";
  if (done) return { label: `工作了${dur}`, diff, diffText, running: false };
  if (awaiting) return { label: `等待批准 ${formatWorkDuration(openWaitMs / 1000)} · 已工作 ${dur}`, diff, diffText, running: false };
  const current = [...(state?.steps || [])].reverse().find((step) => step.status === "in_progress" && !isNoiseThoughtStep(step));
  const rawAction = (current ? formatActionLabel(current) : (state?.stage || "")).replace(/^\[已批准\]\s*workspace_exec$/, "执行命令").replace(/^workspace_exec$/, "执行命令");
  const action = rawAction.length > 60 ? rawAction.slice(0, 59) + "…" : rawAction;
  // Devin line: 正在工作 Xs first, current action only as a short suffix.
  return { label: action ? `正在工作 ${dur} · ${action}` : `正在工作 ${dur}`, diff, diffText, running: true };
}
export function formatTaskStepMeta(step = {}, nowMs = Date.now()) {
  const exit = step.exitCode !== undefined && step.exitCode !== 0 ? t("bgExit", { code: step.exitCode }) : "";
  const failure = step.status === "failed" && step.error ? stripAnsi(step.error).slice(0, 60) : "";
  const dur = step.kind === "thought" && !(Number(step.durationMs) > 0) ? ""
    : Number.isFinite(step.durationMs) && step.durationMs >= 0 && step.status !== "in_progress"
    ? formatStepDuration(step.durationMs)
    : (step.status === "in_progress" && Number.isFinite(step.startedAt) ? `${Math.max(0, Math.round((nowMs - step.startedAt) / 1000))}s` : "");
  const segments = [step.dispatchMs, step.runnerMs, step.returnMs].some((v) => Number.isFinite(v))
    ? "派发 " + formatStepDuration(step.dispatchMs || 0) + " · Runner " + formatStepDuration(step.runnerMs || 0) + " · 返回 " + formatStepDuration(step.returnMs || 0) : "";
  return [failure, exit, dur, segments].filter(Boolean).join(" · ");
}
export function runtimeLabel(state, nowMs = Date.now()) {
  if (state?.legacy) return legacySummaryLabel(state);
  const firstStepMs = (state?.steps || []).reduce((m, st) => (Number.isFinite(st.startedAt) && st.startedAt < m ? st.startedAt : m), Infinity);
  const start = Number.isFinite(state?.turnStartedAt) ? state.turnStartedAt : (Number.isFinite(firstStepMs) ? firstStepMs : Date.parse(state.createdAt || ""));
  if (!Number.isFinite(start)) return "";
  // Same per-turn end as formatWorkSummaryText: the turn's last event /
  // completion (turnFinishedAt), not a provisional finishedAt seed. A
  // frozen historical turn never reads nowMs.
  const awaiting = stateAwaitingApproval(state);
  const end = state.frozen || (state.finishedAt && !awaiting)
    ? (Number.isFinite(state.turnFinishedAt) ? state.turnFinishedAt : Date.parse(state.finishedAt || "")) : nowMs;
  const openWaitMs = awaiting && Number.isFinite(state.awaitingSinceMs) ? Math.max(0, nowMs - state.awaitingSinceMs) : 0;
  const serverMs = serverWorkMs(state, nowMs);
  const seconds = Math.max(0, Math.round((serverMs !== null ? serverMs : (end - start - (Number(state.timerPausedMs) || 0) - openWaitMs)) / 1000));
  const text = seconds >= 60 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
  if (awaiting) return t("bgAwaitingApproval", { time: text });
  return t(state.finishedAt ? "bgFinished" : "bgRuntime", { time: text });
}
function el(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
export function patchSummaryNode(node, state, { onStop, openSteps = null, nowMs = Date.now() } = {}) {
  const info = formatWorkSummaryText(state, nowMs); node.dataset.state = info.running ? "running" : "done";
  const line = node._summaryLine || node.querySelector?.(".work-summary-line"); if (!line) return node;
  const textEl = node._summaryText || line.querySelector?.(".work-summary-text"); if (textEl) textEl.textContent = info.label;
  let diffEl = node._summaryDiff || line.querySelector?.(".work-summary-diff");
  if (info.diff.hasDiff && (info.diff.additions > 0 || info.diff.deletions > 0)) {
    if (!diffEl) { diffEl = el("span", "work-summary-diff"); line.append(diffEl); node._summaryDiff = diffEl; }
    diffEl.replaceChildren(el("span", "diff-add", `+${info.diff.additions}`), el("span", "diff-del", `-${info.diff.deletions}`));
  } else if (diffEl) { diffEl.remove?.(); node._summaryDiff = null; }
  const existingStop = line.querySelector?.(".work-summary-stop");
  if (info.running && typeof onStop === "function" && !existingStop) { const stopBtn = el("button", "work-summary-stop", t("bgStopBtn")); stopBtn.type = "button"; stopBtn.addEventListener("click", (ev) => { ev.preventDefault?.(); ev.stopPropagation?.(); stopBtn.disabled = true; onStop(); }); line.append(stopBtn); } else if (!info.running || typeof onStop !== "function") existingStop?.remove?.();
  const panel = node._summaryPanel || node.querySelector?.(".work-summary-panel");
  if (panel) {
    const children = [];
    for (const step of (state.steps || []).filter((step) => !isNoiseThoughtStep(step))) {
      const row = el("details", "work-summary-step");
      row.dataset.state = step.status || "pending"; row.dataset.callId = step.toolCallId || ""; row.dataset.kind = step.kind || ""; row.dataset.eventKind = step.eventKind || "action";
      row.open = Boolean(openSteps?.has(step.key));
      row.addEventListener?.("toggle", () => { if (!openSteps) return; if (row.open) openSteps.add(step.key); else openSteps.delete(step.key); });
      const head = el("summary", "work-summary-step-head");
      head.append(el("span", "work-summary-dot"), el("span", "work-summary-kind", timelineKindLabel(step.eventKind || "action")), el("span", "work-summary-step-title", formatActionLabel(step)), el("span", "work-summary-step-meta", formatTaskStepMeta(step, nowMs)));
      row.append(head);
      const out = (step.lines || []).map(stripAnsi).join("\n");
      if (out) row.append(el("pre", "work-summary-step-log", out));
      if (step.url) { const a = el("a", "work-summary-link", step.url); a.href = step.url; a.target = "_blank"; a.rel = "noopener noreferrer"; row.append(a); }
      children.push(row);
    }
    if (state.systemLogs?.length) {
      const notes = el("details", "work-summary-notes"); notes.open = false;
      notes.append(el("summary", "work-summary-notes-head", "系统备注"), el("pre", "work-summary-step-log", state.systemLogs.map(stripAnsi).join("\n")));
      children.push(notes);
    }
    panel.replaceChildren(...children);
  }
  return node;
}
export function renderWorkSummary(state, { onStop, open = false, nowMs = Date.now() } = {}) {
  const details = el("details", "work-summary"); details.open = Boolean(open);
  const summary = el("summary", "work-summary-line"), textEl = el("span", "work-summary-text", "");
  summary.append(el("span", "work-summary-chevron", ">"), textEl);
  const panel = el("div", "work-summary-panel"); details.append(summary, panel);
  details._summaryLine = summary; details._summaryText = textEl; details._summaryPanel = panel;
  return patchSummaryNode(details, state, { onStop, nowMs });
}

// Approval click resume/settle on one turn's summary state. Waiting
// time is paused out of the duration; settle puts the row back to
// waiting so a retryable failure can be clicked again.
export function resumeApprovalState(state, { toolCallIds = [], commands = [], startedAt = Date.now(), upsertStep } = {}) {
  if (Number.isFinite(state.serverActiveMs)) {
    // Server timing present: freeze the accumulated work at the click
    // and tick from here; the finished event's serverWorkDurationMs
    // replaces this estimate verbatim.
    const ticked = serverWorkMs(state, startedAt);
    if (ticked !== null) state.serverActiveMs = ticked;
    state.timingAnchorMs = startedAt;
    state.serverWorkDurationMs = null;
  } else if (Number.isFinite(state.awaitingSinceMs) && state.awaitingSinceMs < startedAt) {
    state.timerPausedMs = (Number(state.timerPausedMs) || 0) + (startedAt - state.awaitingSinceMs);
    state.awaitingSinceMs = null;
  } else if (Number.isFinite(state.turnFinishedAt) && state.turnFinishedAt < startedAt) state.timerPausedMs = (Number(state.timerPausedMs) || 0) + (startedAt - state.turnFinishedAt);
  state.awaitingSinceMs = null;
  state.frozen = false; state.finishedAt = null; state._finishedAtProvisional = false; state.turnFinishedAt = null;
  state.status = "RUNNING"; state.chatTurnState = "executing"; state.stage = null;
  const ids = (Array.isArray(toolCallIds) ? toolCallIds : []).map(String).filter(Boolean);
  let touched = false;
  for (const step of state.steps) {
    if ((ids.length && ids.includes(step.toolCallId)) || /^\[(?:等待批准|已批准)\]/.test(step.title || "")) {
      step.status = "in_progress"; step.callFinished = false; step.finishedAt = null; step.durationMs = null; step.error = "";
      step.title = "[已批准] " + String(step.title || "").replace(/^\[[^\]]+\]\s*/, ""); touched = true;
    }
  }
  if (!touched && upsertStep) upsertStep(state, "tool:" + (ids[0] || "approval"), { toolCallId: ids[0] || "", kind: "command", tool: "workspace_exec", title: "[已批准] " + (commands.length ? commands.join(" && ") : "workspace_exec"), status: "in_progress", startedAt });
  return state;
}
export function settleApprovalState(state, now = Date.now()) {
  for (const step of state.steps) if (step.status === "in_progress" && /^\[已批准\]/.test(step.title || "")) { step.status = "completed"; step.finishedAt = now; step.title = step.title.replace(/^\[已批准\]/, "[等待批准]"); }
  const ticked = serverWorkMs(state, now);
  if (ticked !== null) { state.serverActiveMs = ticked; state.timingAnchorMs = now; }
  state.status = "CHAT"; state.chatTurnState = "awaiting_approval"; state.stage = null;
  state.finishedAt = new Date(now).toISOString(); state.turnFinishedAt = now;
  if (!Number.isFinite(state.awaitingSinceMs)) state.awaitingSinceMs = now;
  return state;
}

export function applyTimingFields(state, data, atMs) {
  if (Number.isFinite(data?.serverWorkDurationMs)) state.serverWorkDurationMs = data.serverWorkDurationMs;
  if (Number.isFinite(data?.timingActiveMs)) { state.serverActiveMs = data.timingActiveMs; state.timingAnchorMs = atMs; }
  if (Number.isFinite(data?.timingAwaitingMs)) state.serverAwaitingMs = data.timingAwaitingMs;
  if (Number.isFinite(data?.timingStartedAtMs)) state.turnStartedAt = data.timingStartedAtMs;
}

// Step-row helpers (moved from task-panel for the line budget).
export const ORIGIN_TOLERANCE_MS = 2 * 60 * 1000;
const MAX_LINES = 2000;
export function pushUniqueLines(target, lines, seenSet = null) {
  for (const raw of lines) {
    const clean = stripAnsi(raw); if (clean === "") continue; if (seenSet) { if (seenSet.has(clean)) continue; seenSet.add(clean); }
    target.push(clean); }
  if (target.length > MAX_LINES) target.splice(0, target.length - MAX_LINES);
}
export function parseJsonSafe(raw) { if (raw && typeof raw === "object") return raw; try { return JSON.parse(String(raw || "")); } catch { return null; } }
export const toolCallIdOf = (data = {}) => String(data.toolCallId || data.tool_call_id || "").trim(); export function finalizeRunningSteps(state, endMs) {
  const failed = state.status === "FAILED" || state.status === "TIMED_OUT"; for (const s of state.steps) {
    if (s.status !== "in_progress") continue; s.status = failed ? "failed" : "completed";
    s.finishedAt = endMs; if (s.durationMs === null && s.startedAt) s.durationMs = Math.max(0, endMs - s.startedAt);
  }
  // Monotonic: stale summary ends never shrink below the last event.
  state.turnFinishedAt = Number.isFinite(state.turnFinishedAt) ? Math.max(state.turnFinishedAt, endMs) : endMs;
}
export function upsertStep(state, key, patch) {
  let step = state.steps.find((item) => item.key === key); if (!step) {
    step = {
      key, toolCallId: patch.toolCallId || "", kind: patch.kind || "", eventKind: patch.eventKind || "action", tool: patch.tool || "", query: patch.query || "", title: "", status: "pending",
      durationMs: null, durationFromExec: false,
      // Finished-only row (replay): origin = finish - durationMs.
      startedAt: patch.startedAt || (Number.isFinite(patch.durationMs) && patch.finishedAt ? patch.finishedAt - patch.durationMs : state._eventAtMs || Date.now()),
      finishedAt: null, error: "",
      lines: [], seenBatches: new Set(), seenLines: new Set(), branch: "", commitSha: "", path: "",
      additions: null, deletions: null, url: null, exitCode: undefined,
    }; state.steps.push(step);
  }
  // startedAt only moves earlier; an exec.finished durationMs outranks
  // later helper events (command.finished must not erase it).
  const { startedAt, durationMs, durationSource, ...rest } = patch;
  // Out-of-order: a late started event must not flip a finished
  // tool_call back to in_progress (per-command finishes don't set
  // callFinished, so multi-command execs can still mark it running).
  if (step.callFinished && rest.status === "in_progress") delete rest.status;
  Object.assign(step, rest);
  if (Number.isFinite(startedAt)) step.startedAt = Math.min(step.startedAt || startedAt, startedAt);
  if (Number.isFinite(durationMs) && !(step.durationFromExec && durationSource !== "exec")) {
    step.durationMs = durationMs;
    if (durationSource === "exec") step.durationFromExec = true;
  }
  if (step.status === "completed" || step.status === "failed") {
    if (!step.finishedAt) step.finishedAt = Date.now();
    if (step.durationMs === null && step.startedAt) step.durationMs = Math.max(0, step.finishedAt - step.startedAt);
  }
  if (Number.isFinite(step.startedAt)) noteTurnStart(state, step.startedAt);
  return step;
}
// Origin insurance: events/steps predating this turn's origin beyond
// tolerance never drag its timer start back (the 251-minute bug).
export function noteTurnStart(state, atMs) {
  if (!Number.isFinite(atMs)) return;
  if (Number.isFinite(state._turnOriginMs) && atMs < state._turnOriginMs - ORIGIN_TOLERANCE_MS) return;
  state.turnStartedAt = Number.isFinite(state.turnStartedAt) ? Math.min(state.turnStartedAt, atMs) : atMs;
}
// One summary row per tool_call_id; all its events update the same step.
export const stepKeyForCall = (callId, seq) => `tool:${callId || seq}`;
export function findStepForOutput(state, callId) {
  if (!callId) return null;
  return state.steps.find((i) => i.key === stepKeyForCall(callId))
    || upsertStep(state, stepKeyForCall(callId), { toolCallId: callId, kind: "command", title: "", status: "in_progress" });
}
