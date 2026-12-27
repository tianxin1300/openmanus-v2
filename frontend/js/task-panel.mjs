// Single-line collapsible work summary embedded in the assistant message flow.
import { t } from "./i18n.mjs";
import { isTerminalStatus, formatStepDuration } from "./progress.mjs";
import { createTaskStreams } from "./task-stream.mjs";
const MAX_LINES = 2000;
const REFRESH_TYPES = new Set(["status", "step", "ci", "deploy", "exec.started", "exec.finished", "command.started", "output", "command.finished", "tool.call.started", "tool.call.finished", "tool.call.deduplicated", "tool.mount.failed", "tool.approval.requested", "tool.approval.approved", "tool.approval.rejected", "task.spawned", "assistant.delta"]);
const CI_LABELS = { pending: "进行中", queued: "排队中", in_progress: "进行中", completed: "已完成", success: "已通过", failure: "未通过", cancelled: "已取消", timed_out: "已超时", skipped: "已跳过", failed: "失败", unconfirmed: "未确认" };
const isAwaitingApproval = (status) => status === "AWAITING_APPROVAL";
const locCi = (s) => CI_LABELS[String(s || "").toLowerCase()] || "处理中";
const isPanelFinished = (status, deployStatus = null, lastTurnStatus = null) => (status === "CHAT" && Boolean(lastTurnStatus && lastTurnStatus !== "pending")) || (isTerminalStatus(status) && !isAwaitingApproval(status) && deployStatus !== "pending");
const isPanelRunning = (status, deployStatus = null, lastTurnStatus = null) => !isPanelFinished(status, deployStatus, lastTurnStatus) && !isAwaitingApproval(status);
export const stripAnsi = (value) => String(value ?? "").replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "");
const READ_TOOL_RE = /^(?:read_file|get_file|get_file_contents|view_file|cat_file)$/i, SEARCH_TOOL_RE = /^(?:search_code|search_issues|search_repos|search_prs|find_files|grep|search_files)$/i, EDIT_TOOL_RE = /^(?:write_file|create_file|update_file|patch_file|edit_file|workspace_edit)$/i;
export function classifyActionKind({ type = "", tool = "", command = "", kind = "" } = {}) {
  if (["thought", "command", "read", "search", "edit", "mcp"].includes(kind)) return kind;
  if (type === "thought") return "thought";
  if (type === "exec.started" || type === "command.started" || type === "command.finished" || command) return "command";
  if (READ_TOOL_RE.test(tool)) return "read"; if (SEARCH_TOOL_RE.test(tool)) return "search"; if (EDIT_TOOL_RE.test(tool)) return "edit";
  return tool ? "mcp" : "command";
}
export function formatActionLabel(step = {}) {
  const title = stripAnsi(step.title || "").trim();
  const kind = step.kind || "";
  if (kind === "thought") { const sec = Math.max(1, Math.round((Number(step.durationMs) || 1000) / 1000)); return `Thought for ${sec}s`; }
  if (kind === "command") return title ? `Ran ${title}` : "Ran command";
  if (kind === "read") return `Read ${step.path || title || "file"}`;
  if (kind === "search") return `Searched ${step.query || title || "query"}`;
  if (kind === "edit") { const diff = (typeof step.additions === "number" || typeof step.deletions === "number") ? ` +${step.additions ?? 0} -${step.deletions ?? 0}` : ""; return `Edited ${step.path || title || "file"}${diff}`; }
  if (kind === "mcp" && step.tool) return `Called ${step.tool} on MCP${step.path ? " · " + step.path : step.branch ? " · " + step.branch : ""}`;
  return title || t("bgStepFallback");
}
export function formatWorkDuration(seconds) { const s = Math.max(0, Math.round(Number(seconds) || 0)); return s >= 60 ? `${Math.floor(s / 60)}分${s % 60}秒` : `${s}秒`; }
export function aggregateFileDiff(state) { let additions = 0, deletions = 0, hasDiff = false; for (const step of state?.steps || []) { if (typeof step.additions === "number" && step.additions >= 0) { additions += step.additions; hasDiff = true; } if (typeof step.deletions === "number" && step.deletions >= 0) { deletions += step.deletions; hasDiff = true; } } return { additions, deletions, hasDiff }; }
export function formatWorkSummaryText(state, nowMs = Date.now()) {
  const firstStepMs = (state?.steps || []).reduce((m, st) => (Number.isFinite(st.startedAt) && st.startedAt < m ? st.startedAt : m), Infinity);
  const startMs = Number.isFinite(state?.turnStartedAt) ? state.turnStartedAt : (Number.isFinite(firstStepMs) ? firstStepMs : nowMs);
  const done = Boolean(state?.finishedAt && !isAwaitingApproval(state?.status));
  const rawEnd = done ? (Number.isFinite(state?.turnFinishedAt) ? state.turnFinishedAt : (Date.parse(state.finishedAt) || nowMs)) : nowMs;
  const endMs = Math.max(startMs, rawEnd);
  const dur = formatWorkDuration((endMs - startMs) / 1000);
  const diff = aggregateFileDiff(state);
  const diffText = diff.hasDiff && (diff.additions > 0 || diff.deletions > 0) ? ` +${diff.additions} -${diff.deletions}` : "";
  if (isAwaitingApproval(state?.status)) return { label: `等待批准 ${dur}`, diff, diffText, running: false };
  return done ? { label: `工作了${dur}`, diff, diffText, running: false } : { label: `正在工作 ${dur}`, diff, diffText, running: true };
}
function pushUniqueLines(target, lines, seenSet = null) {
  for (const raw of lines) {
    const clean = stripAnsi(raw);
    if (clean === "") continue;
    if (seenSet) { if (seenSet.has(clean)) continue; seenSet.add(clean); }
    target.push(clean);
  }
  if (target.length > MAX_LINES) target.splice(0, target.length - MAX_LINES);
}
function parseJsonSafe(raw) { if (raw && typeof raw === "object") return raw; try { return JSON.parse(String(raw || "")); } catch { return null; } }
const toolCallIdOf = (data = {}) => String(data.toolCallId || data.tool_call_id || "").trim();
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
      key, toolCallId: patch.toolCallId || "", kind: patch.kind || "", tool: patch.tool || "", query: patch.query || "", title: "", status: "pending",
      durationMs: null, durationFromExec: false, startedAt: patch.startedAt || Date.now(), finishedAt: null,
      lines: [], seenBatches: new Set(), seenLines: new Set(), branch: "", commitSha: "", path: "",
      additions: null, deletions: null, url: null, exitCode: undefined,
    };
    state.steps.push(step);
  }
  // startedAt only ever moves earlier; durationMs only accepts a real
  // (non-null) value, and an exec.finished duration outranks later
  // helper events (e.g. command.finished without durationMs must not
  // erase it and force a recompute from a shifted start).
  const { startedAt, durationMs, durationSource, ...rest } = patch;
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
  if (Number.isFinite(step.startedAt)) {
    state.turnStartedAt = Number.isFinite(state.turnStartedAt) ? Math.min(state.turnStartedAt, step.startedAt) : step.startedAt;
  }
  return step;
}
// One summary row per tool_call_id; all its events update the same step.
const stepKeyForCall = (callId, seq) => `tool:${callId || seq}`;
function findStepForOutput(state, callId) {
  if (!callId) return null;
  return state.steps.find((i) => i.key === stepKeyForCall(callId))
    || upsertStep(state, stepKeyForCall(callId), { toolCallId: callId, kind: "command", title: "", status: "in_progress" });
}
export function createAssistantStream({ container, createElement } = {}) {
  let bubble = null, bodyEl = null, summaryHost = null, text = "", activeTurnId = "", activeRound = 0, appliedOffset = 0;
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
  function begin(turnId = "") { finish(); activeTurnId = String(turnId || ""); activeRound = 0; appliedOffset = 0; text = ""; }
  function applyDelta(data = {}) {
    const chunk = typeof data === "string" ? data : String(data?.text ?? ""); if (!chunk) return false;
    const dTurn = typeof data === "object" && data?.turnId ? String(data.turnId) : "";
    if (activeTurnId && dTurn && dTurn !== activeTurnId) return false;
    const dRound = typeof data === "object" && Number.isSafeInteger(data?.round) ? data.round : activeRound;
    if (dRound < activeRound) return false;
    if (dRound > activeRound) { activeRound = dRound; text = ""; appliedOffset = 0; }
    const dOffset = typeof data === "object" && Number.isSafeInteger(data?.offset) ? data.offset : null;
    let slice = chunk;
    if (dOffset !== null) { if (dOffset + chunk.length <= appliedOffset) return false; if (dOffset < appliedOffset) slice = chunk.slice(appliedOffset - dOffset); appliedOffset = Math.max(appliedOffset, dOffset + chunk.length); }
    else appliedOffset += chunk.length;
    if (!slice) return false; append(slice); return true;
  }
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
      bubble = null; bodyEl = null; summaryHost = null; text = ""; activeTurnId = ""; activeRound = 0; appliedOffset = 0;
      return saved;
    }
    bubble.remove?.();
    bubble = null; bodyEl = null; summaryHost = null; text = "";
    return null;
  }
  return { begin, append, applyDelta, ensureBubble, attachSummary, getSummaryHost: () => summaryHost, getText: () => text, finish, bubble: () => bubble };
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
    upsertStep(state, stepKeyForCall(call, event.seq), { toolCallId: call, kind: "command", tool: "workspace_exec", title: cmdText, status: "in_progress", startedAt: atMs });
  } else if (event.type === "command.started") {
    const idx = data.index ?? 0, key = stepKeyForCall(call, event.seq), cmd = String(data.command || "");
    const existingCmd = state.steps.find((i) => i.key === key);
    upsertStep(state, key, { toolCallId: call, kind: "command", tool: "workspace_exec", ...(existingCmd?.title?.includes(" && ") ? {} : { title: cmd }), status: "in_progress", startedAt: atMs });
    if (!state.startedCommandKeys[key]) { pushUniqueLines(state.lines, [`$ ${cmd}`]); state.startedCommandKeys[key] = true; }
  } else if (event.type === "output") {
    const idx = data.index ?? 0, stream = String(data.stream || "stdout");
    const rawLines = (Array.isArray(data.lines) ? data.lines : []).map(stripAnsi).filter((l) => l !== "");
    if (!rawLines.length) return state;
    const batchKey = `${call}|${idx}|${stream}|${rawLines.join("\n")}`;
    const step = findStepForOutput(state, call);
    if (step) {
      if (step.seenBatches.has(batchKey)) return state;
      step.seenBatches.add(batchKey);
      pushUniqueLines(step.lines, rawLines, step.seenLines);
    }
    if (!state.seenLogBatches.has(batchKey)) { state.seenLogBatches.add(batchKey); pushUniqueLines(state.lines, rawLines); }
  } else if (event.type === "command.finished") {
    upsertStep(state, stepKeyForCall(call, event.seq), {
      toolCallId: call, kind: "command", tool: "workspace_exec", ...(data.command && !state.steps.find((i) => i.key === stepKeyForCall(call, event.seq))?.title?.includes(" && ") ? { title: String(data.command) } : {}),
      status: data.exitCode === 0 && !data.timedOut ? "completed" : "failed",
      exitCode: data.exitCode, durationMs: data.durationMs ?? null, durationSource: "command", finishedAt: atMs,
    });
  } else if (event.type === "exec.finished") {
    const key = stepKeyForCall(call, event.seq);
    const patch = { toolCallId: call, status: data.status === "completed" ? "completed" : "failed", durationMs: data.durationMs ?? null, durationSource: "exec", finishedAt: atMs };
    if (data.afterSha) patch.commitSha = String(data.afterSha).slice(0, 8);
    if (data.runUrl) patch.url = data.runUrl;
    upsertStep(state, key, patch);
  } else if (event.type === "stream.warning") {
    const msg = stripAnsi(data.message || "日志推送已回退到最终结果兜底。");
    state.streamWarning = msg; if (!state.systemLogs.includes(msg)) pushUniqueLines(state.systemLogs, [msg]);
  } else if (event.type === "status") {
    state.status = data.to || state.status;
    state.finishedAt = isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus) ? (event.at || new Date().toISOString()) : null;
    if (state.finishedAt) finalizeRunningSteps(state, atMs);
  } else if (event.type === "step") {
    upsertStep(state, `step:${data.id}`, { toolCallId: call, title: data.title || t("bgStepFallback"), status: data.status || "pending", durationMs: data.durationMs ?? null, durationSource: "step", startedAt: atMs });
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
  } else if (event.type === "tool.call.started" || event.type === "tool.call.deduplicated") {
    // Every tool_call gets exactly one dynamic summary row, including the
    // direct-API fast path and same-round deduplicated calls.
    const tool = String(data.tool || "tool");
    const args = parseJsonSafe(data.args);
    const commands = Array.isArray(data.commands) ? data.commands : (Array.isArray(args?.commands) ? args.commands : []);
    const path = args?.path || data.target?.path || "", branch = args?.branch || data.target?.branch || "", query = args?.query || args?.q || args?.pattern || "";
    const kind = tool === "workspace_exec" ? "command" : classifyActionKind({ tool });
    const title = commands.length ? commands.join(" && ")
      : path ? `${tool} · ${path}` : query ? `${tool} · ${query}` : branch ? `${tool} · ${branch}` : tool;
    const existing = state.steps.find((item) => item.key === stepKeyForCall(call, event.seq));
    const step = upsertStep(state, stepKeyForCall(call, event.seq), {
      toolCallId: call, kind, tool, query,
      ...(existing?.title?.includes(" && ") && !title.includes(" && ") ? {} : { title }),
      status: event.type === "tool.call.deduplicated" ? (data.ok === false ? "failed" : "completed") : "in_progress",
      startedAt: atMs, path, branch,
      ...(event.type === "tool.call.deduplicated" ? { durationMs: data.durationMs ?? 0, finishedAt: atMs } : {}),
    });
    if (event.type === "tool.call.deduplicated") pushUniqueLines(step.lines, ["与本轮相同调用已折叠，未重复执行，复用其结果。"], step.seenLines);
    else if (data.args && tool !== "workspace_exec") pushUniqueLines(step.lines, [String(data.args)], step.seenLines);
    if (data.patch_blob_sha) pushUniqueLines(step.lines, ["patch_blob_sha: " + data.patch_blob_sha], step.seenLines);
  } else if (event.type === "tool.call.finished") {
    const tool = String(data.tool || "tool");
    const ok = Boolean(data.ok), rawTxt = ok ? (data.result || "已完成") : (data.error || "执行失败");
    const parsed = parseJsonSafe(data.result), key = stepKeyForCall(call, event.seq);
    const existing = state.steps.find((item) => item.key === key);
    const commands = Array.isArray(data.commands) ? data.commands : [];
    const patch = {
      toolCallId: call, kind: existing?.kind || (tool === "workspace_exec" ? "command" : classifyActionKind({ tool })), tool,
      status: ok ? "completed" : "failed", finishedAt: atMs,
      durationMs: Number.isFinite(data.durationMs) ? data.durationMs : null, durationSource: "tool",
      ...(commands.length && !existing?.title ? { title: commands.join(" && ") } : {}),
    };
    if (parsed?.after_sha || parsed?.sha || parsed?.commit_sha) patch.commitSha = String(parsed.after_sha || parsed.sha || parsed.commit_sha).slice(0, 8);
    if (data.after_sha) patch.commitSha = String(data.after_sha).slice(0, 8);
    if (parsed?.branch) patch.branch = String(parsed.branch);
    if (typeof parsed?.additions === "number") patch.additions = parsed.additions;
    if (typeof parsed?.deletions === "number") patch.deletions = parsed.deletions;
    if (data.target?.path && !existing?.path) patch.path = data.target.path;
    const step = upsertStep(state, key, patch);
    if (!step.title) step.title = commands.length ? commands.join(" && ") : tool;
    pushUniqueLines(step.lines, [String(rawTxt).slice(0, 1200)], step.seenLines);
  } else if (event.type === "tool.approval.requested" || event.type === "tool.approval.approved" || event.type === "tool.approval.rejected") {
    const tag = event.type.endsWith("requested") ? "等待批准" : event.type.endsWith("approved") ? "已批准" : "已拒绝";
    const status = event.type.endsWith("requested") || event.type.endsWith("approved") ? "in_progress" : "failed";
    const commands = Array.isArray(data.commands) ? data.commands : (data.command ? [data.command] : []);
    const tool = String(data.tool || "workspace_exec");
    const existing = state.steps.find((item) => item.key === stepKeyForCall(call, event.seq));
    const baseTitle = commands.length ? commands.join(" && ") : (existing?.title?.replace(/^\[[^\]]+\]\s*/, "") || tool);
    const step = upsertStep(state, stepKeyForCall(call, event.seq), {
      toolCallId: call, kind: tool === "workspace_exec" ? "command" : classifyActionKind({ tool }), tool,
      title: `[${tag}] ${baseTitle}`, status, startedAt: atMs,
      ...(event.type.endsWith("rejected") ? { finishedAt: atMs, durationMs: Number.isFinite(data.durationMs) ? data.durationMs : null } : {}),
    });
    if (data.patch_blob_sha) pushUniqueLines(step.lines, ["patch_blob_sha: " + data.patch_blob_sha], step.seenLines);
  } else if (event.type === "thought") {
    upsertStep(state, `thought:${call || event.seq}`, { toolCallId: call, kind: "thought", title: stripAnsi(data.text || ""), status: "completed", durationMs: data.durationMs ?? 1000, durationSource: "thought", startedAt: atMs, finishedAt: atMs });
  } else if (event.type === "assistant.delta") {
    state.streamingText = (state.streamingText || "") + String(data.text || "");
  } else if (event.type === "task.spawned") {
    upsertStep(state, `spawn:${event.seq}`, { toolCallId: call, title: `子任务 ${String(data.spawnedTaskId || "").slice(0, 12)}`, status: "completed", finishedAt: atMs });
  }
  return state;
}
export function acceptTaskEvent(state, event) { if (!state || !event || !Number.isSafeInteger(event.seq) || event.seq <= state.lastSeq) return false; reduceTaskEvent(state, event); return true; }
export function applyTaskSummary(state, summary = {}) {
  if (!state || !summary) return state;
  if (summary.status) state.status = summary.status;
  if (Object.hasOwn(summary, "deployStatus")) state.deployStatus = summary.deployStatus || null;
  if (Object.hasOwn(summary, "lastTurnStatus")) state.lastTurnStatus = summary.lastTurnStatus || null;
  if (summary.customTitle || summary.instruction) state.title = summary.customTitle || summary.instruction;
  if (summary.createdAt && !state.createdAt) state.createdAt = summary.createdAt;
  if (summary.turnId && state.turnId !== summary.turnId) state.turnId = summary.turnId;
  if (summary.streamWarning && state.streamWarning !== summary.streamWarning) {
    state.streamWarning = stripAnsi(summary.streamWarning);
    pushUniqueLines(state.systemLogs, [state.streamWarning]);
  }
  if (isPanelFinished(state.status, state.deployStatus, state.lastTurnStatus)) {
    state.finishedAt = state.finishedAt || summary.updatedAt || new Date().toISOString();
    const rawEnd = Date.parse(state.finishedAt) || Date.now(); finalizeRunningSteps(state, Number.isFinite(state.turnStartedAt) ? Math.max(state.turnStartedAt, rawEnd) : rawEnd);
  } else {
    state.finishedAt = null;
    state.turnFinishedAt = null;
  }
  return state;
}
export function formatTaskStepMeta(step = {}, nowMs = Date.now()) {
  const exit = step.exitCode !== undefined && step.exitCode !== 0 ? t("bgExit", { code: step.exitCode }) : "";
  const dur = Number.isFinite(step.durationMs) && step.durationMs >= 0 && step.status !== "in_progress"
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
function el(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
function patchSummaryNode(node, state, { onStop, openSteps = null, nowMs = Date.now() } = {}) {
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
    for (const step of state.steps || []) {
      const row = el("details", "work-summary-step");
      row.dataset.state = step.status || "pending"; row.dataset.callId = step.toolCallId || ""; row.dataset.kind = step.kind || "";
      row.open = Boolean(openSteps?.has(step.key));
      row.addEventListener?.("toggle", () => { if (!openSteps) return; if (row.open) openSteps.add(step.key); else openSteps.delete(step.key); });
      const head = el("summary", "work-summary-step-head");
      head.append(el("span", "work-summary-dot"), el("span", "work-summary-step-title", formatActionLabel(step)), el("span", "work-summary-step-meta", formatTaskStepMeta(step, nowMs)));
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
export function createWorkSummary({ api, getRepo, onTaskEvent, onListChanged, EventSourceImpl = globalThis.EventSource } = {}) {
  const states = new Map(), hosts = new Map(), openState = new Map(), openStepsByTask = new Map();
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
    let openSteps = openStepsByTask.get(taskId); if (!openSteps) { openSteps = new Set(); openStepsByTask.set(taskId, openSteps); }
    patchSummaryNode(host, state, { onStop, openSteps });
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
    if (!acceptTaskEvent(state, event)) return false;
    if (REFRESH_TYPES.has(event.type)) onTaskEvent?.(taskId, state.repo, event);
    renderHost(taskId);
    if (state.steps.some((s) => s.status === "in_progress")) ensureTimer(); else stopTimerIfIdle();
    return true;
  }
  function resetTurn(taskId, opts = {}) {
    streams.close?.(taskId);
    const state = states.get(taskId), nowMs = Number.isFinite(opts.startedAt) ? opts.startedAt : Date.now(), now = new Date(nowMs).toISOString();
    if (state) {
      state.steps = []; state.lines = []; state.systemLogs = []; state.streamWarning = null;
      state.execCommandCounts = {}; state.startedCommandKeys = {}; state.seenLogBatches = new Set();
      state.turnId = opts.turnId || ""; state.createdAt = now; state.turnStartedAt = nowMs; state.turnFinishedAt = null;
      state.finishedAt = null; state.status = "RUNNING"; state.lastTurnStatus = "running"; state.streamingText = "";
    }
    openState.delete(taskId); openStepsByTask.delete(taskId); hosts.delete(taskId); stopTimerIfIdle();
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
    close: (taskId) => streams.close?.(taskId), closeAll: () => { streams.closeAll?.(); if (timer) { clearInterval(timer); timer = null; } openState.clear(); openStepsByTask.clear(); }, discover: async () => {},
  };
}