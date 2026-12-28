// Single-line work summary: ONE row per turn (conversationId+turnId); hydrate() rebuilds history rows; turn-less events never join current.
import { t, humanErrorText } from "./i18n.mjs"; import { isTerminalStatus } from "./progress.mjs"; import { createTaskStreams } from "./task-stream.mjs"; import { createEventRouter, createHistoryHydrator, freezeTurnState, groupEventsByTurn, LEGACY_TURN_ID, ORIGIN_TOLERANCE_MS } from "./history-hydrate.mjs";
export { groupEventsByTurn, LEGACY_TURN_ID };
import { classifyActionKind, diffStatsOf, eventKindOf, formatWorkSummaryText, isAwaitingApproval, patchSummaryNode, renderWorkSummary, resumeApprovalState, settleApprovalState, stripAnsi } from "./summary-format.mjs";
export { createAssistantStream } from "./assistant-stream.mjs"; export { aggregateFileDiff, classifyActionKind, eventKindOf, formatActionLabel, formatTaskStepMeta, formatWorkDuration, formatWorkSummaryText, renderWorkSummary, runtimeLabel, stripAnsi, timelineKindLabel } from "./summary-format.mjs";
const MAX_LINES = 2000;
// assistant.delta is deliberately absent: deltas only append text and must never trigger a full panel rebuild or an api.task refetch.
const REFRESH_TYPES = new Set(["status", "step", "ci", "deploy", "exec.started", "exec.finished", "command.started", "output", "command.finished", "tool.call.started", "tool.call.finished", "tool.call.deduplicated", "tool.mount.failed", "tool.approval.requested", "tool.approval.approved", "tool.approval.rejected", "tool.approval.resolved", "chat.turn.finished", "task.spawned", "turn.stage"]);
const CI_LABELS = { pending: "进行中", queued: "排队中", in_progress: "进行中", completed: "已完成", success: "已通过", failure: "未通过", cancelled: "已取消", timed_out: "已超时", skipped: "已跳过", failed: "失败", unconfirmed: "未确认" };
const locCi = (s) => CI_LABELS[String(s || "").toLowerCase()] || "处理中";
const CHAT_TURN_ACTIVE = new Set(["queued", "planning", "model_turn", "tool_call", "executing", "verifying"]);
export const chatTurnStateOf = (summary = {}) => summary.chatTurnState || summary.chatTurn?.state || null;
const isPanelFinished = (status, deployStatus = null, chatTurnState = null) => !CHAT_TURN_ACTIVE.has(chatTurnState) && ((status === "CHAT" && Boolean(chatTurnState)) || (isTerminalStatus(status) && !isAwaitingApproval(status) && deployStatus !== "pending"));
const isPanelRunning = (status, deployStatus = null, chatTurnState = null) => CHAT_TURN_ACTIVE.has(chatTurnState) || (!isPanelFinished(status, deployStatus, chatTurnState) && !isAwaitingApproval(status) && chatTurnState !== "awaiting_approval");
function pushUniqueLines(target, lines, seenSet = null) {
  for (const raw of lines) {
    const clean = stripAnsi(raw); if (clean === "") continue; if (seenSet) { if (seenSet.has(clean)) continue; seenSet.add(clean); }
    target.push(clean); }
  if (target.length > MAX_LINES) target.splice(0, target.length - MAX_LINES);
}
function parseJsonSafe(raw) { if (raw && typeof raw === "object") return raw; try { return JSON.parse(String(raw || "")); } catch { return null; } }
const toolCallIdOf = (data = {}) => String(data.toolCallId || data.tool_call_id || "").trim(); function finalizeRunningSteps(state, endMs) {
  const failed = state.status === "FAILED" || state.status === "TIMED_OUT"; for (const s of state.steps) {
    if (s.status !== "in_progress") continue; s.status = failed ? "failed" : "completed";
    s.finishedAt = endMs; if (s.durationMs === null && s.startedAt) s.durationMs = Math.max(0, endMs - s.startedAt);
  }
  // Monotonic: stale summary ends never shrink below the last event.
  state.turnFinishedAt = Number.isFinite(state.turnFinishedAt) ? Math.max(state.turnFinishedAt, endMs) : endMs;
}
function upsertStep(state, key, patch) {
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
function noteTurnStart(state, atMs) {
  if (!Number.isFinite(atMs)) return;
  if (Number.isFinite(state._turnOriginMs) && atMs < state._turnOriginMs - ORIGIN_TOLERANCE_MS) return;
  state.turnStartedAt = Number.isFinite(state.turnStartedAt) ? Math.min(state.turnStartedAt, atMs) : atMs;
}
// One summary row per tool_call_id; all its events update the same step.
const stepKeyForCall = (callId, seq) => `tool:${callId || seq}`;
function findStepForOutput(state, callId) {
  if (!callId) return null;
  return state.steps.find((i) => i.key === stepKeyForCall(callId))
    || upsertStep(state, stepKeyForCall(callId), { toolCallId: callId, kind: "command", title: "", status: "in_progress" });
}
export function createTaskState(summary = {}) {
  const state = {
    taskId: summary.taskId, repo: summary.repo,
    title: summary.customTitle || summary.instruction || "",
    status: summary.status || "", deployStatus: summary.deployStatus || null,
    chatTurnState: chatTurnStateOf(summary),
    createdAt: summary.createdAt || null, finishedAt: null,
    turnId: summary.turnId || summary.lastTurnId || "",
    // Timer origin is this turn only; createdAt seeds only turn-less
    // single-run work tasks, never a chat turn (84-minute bug).
    turnStartedAt: Number.isFinite(summary.turnStartedAt) ? summary.turnStartedAt
      : (!summary.turnId && !summary.lastTurnId && Number.isFinite(Date.parse(summary.createdAt || "")) ? Date.parse(summary.createdAt) : null),
    turnFinishedAt: null,
    // frozen: historical turn pinned to its last event; legacy: untimed.
    frozen: false, legacy: (summary.turnId || summary.lastTurnId || "") === LEGACY_TURN_ID,
    lastSeq: 0, execCommandCounts: {}, startedCommandKeys: {}, toolMountCount: null,
    steps: [], lines: [], systemLogs: [], seenLogBatches: new Set(), streamWarning: null, streamingText: "", streamingOffset: 0,
    // Cumulative task diff hangs only on the current turn.
    diffStats: (summary.turnId || summary.lastTurnId || "") === LEGACY_TURN_ID ? null : diffStatsOf(summary),
  };
  return summary.streamWarning ? applyTaskSummary(state, { streamWarning: summary.streamWarning }) : state;
}
export function reduceTaskEvent(state, event) {
  if (!event || event.seq <= state.lastSeq) return state;
  state.lastSeq = event.seq;
  const data = event.data || {}, call = toolCallIdOf(data), atMs = Date.parse(event.at || "") || Date.now();
  const eventKind = eventKindOf(event);
  state._eventAtMs = atMs;
  // Turn bounds from this turn's own events (origin-guarded min/max);
  // a frozen turn's end is owned by freezeTurnState.
  noteTurnStart(state, atMs);
  if (!state.frozen) state.turnFinishedAt = Number.isFinite(state.turnFinishedAt) ? Math.max(state.turnFinishedAt, atMs) : atMs;
  if (event.type === "turn.stage") {
    state.stage = data.label || data.stage || null; state.stageBudgetMs = data.budgetMs || null;
    // Plan line in the timeline (kind=plan): one row per model round.
    if (eventKind === "plan") upsertStep(state, `plan:${event.seq}`, { toolCallId: "", kind: "thought", eventKind, title: data.label || "模型生成中", status: "completed", startedAt: atMs, finishedAt: atMs });
  }
  else if (event.type === "exec.started") {
    const commands = Array.isArray(data.commands) ? data.commands : [];
    state.execCommandCounts[call] = commands.length;
    const cmdText = commands.join(" && ");
    upsertStep(state, stepKeyForCall(call, event.seq), { toolCallId: call, kind: "command", eventKind, tool: "workspace_exec", title: cmdText, status: "in_progress", startedAt: atMs });
  } else if (event.type === "command.started") {
    const idx = data.index ?? 0, key = stepKeyForCall(call, event.seq), cmd = String(data.command || "");
    const existingCmd = state.steps.find((i) => i.key === key);
    upsertStep(state, key, { toolCallId: call, kind: "command", eventKind, tool: "workspace_exec", ...(existingCmd?.title?.includes(" && ") ? {} : { title: cmd }), status: "in_progress", startedAt: atMs });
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
      toolCallId: call, kind: "command", eventKind, tool: "workspace_exec", ...(data.command && !state.steps.find((i) => i.key === stepKeyForCall(call, event.seq))?.title?.includes(" && ") ? { title: String(data.command) } : {}),
      status: data.exitCode === 0 && !data.timedOut ? "completed" : "failed",
      exitCode: data.exitCode, durationMs: data.durationMs ?? null, durationSource: "command", finishedAt: atMs,
    });
  } else if (event.type === "exec.finished") {
    const key = stepKeyForCall(call, event.seq);
    const patch = { toolCallId: call, eventKind, status: data.status === "completed" ? "completed" : "failed", durationMs: data.durationMs ?? null, durationSource: "exec", finishedAt: atMs, callFinished: true, dispatchMs: Number.isFinite(data.dispatch_ms) ? data.dispatch_ms : null, runnerMs: Number.isFinite(data.runner_ms) ? data.runner_ms : null, returnMs: Number.isFinite(data.return_ms) ? data.return_ms : null };
    if (data.afterSha) patch.commitSha = String(data.afterSha).slice(0, 8);
    if (data.runUrl) patch.url = data.runUrl;
    upsertStep(state, key, patch);
  } else if (event.type === "stream.warning") {
    const msg = stripAnsi(data.message || "日志推送已回退到最终结果兜底。");
    state.streamWarning = msg; if (!state.systemLogs.includes(msg)) pushUniqueLines(state.systemLogs, [msg]);
  } else if (event.type === "status") {
    state.status = data.to || state.status;
    state.finishedAt = isPanelFinished(state.status, state.deployStatus, state.chatTurnState) ? (event.at || new Date().toISOString()) : null;
    state._finishedAtProvisional = !event.at && Boolean(state.finishedAt);
    if (state.finishedAt) finalizeRunningSteps(state, atMs);
  } else if (event.type === "step") {
    upsertStep(state, `step:${data.id}`, { toolCallId: call, eventKind, title: data.title || t("bgStepFallback"), status: data.status || "pending", durationMs: data.durationMs ?? null, durationSource: "step", startedAt: atMs });
  } else if (event.type === "ci" || event.type === "deploy") {
    const done = data.status === "completed" && (data.conclusion || "success") === "success";
    if (event.type === "deploy") {
      state.deployStatus = data.status || state.deployStatus;
      if (state.deployStatus === "pending") { state.finishedAt = null; state._finishedAtProvisional = false; }
      else if (isPanelFinished(state.status, state.deployStatus, state.chatTurnState)) {
        if (event.at) { state.finishedAt = event.at; state._finishedAtProvisional = false; }
        else if (!state.finishedAt) { state.finishedAt = new Date().toISOString(); state._finishedAtProvisional = true; }
      }
    }
    upsertStep(state, event.type, {
      toolCallId: call, eventKind, title: t(event.type === "ci" ? "bgCi" : "bgDeploy", { status: locCi(data.conclusion || data.status) }),
      status: data.status === "pending" ? "in_progress" : done ? "completed" : "failed",
      url: data.runUrl || null, finishedAt: data.status === "pending" ? null : atMs,
    });
  } else if (event.type === "tool.mounted") {
    state.toolMountCount = Number(data.count) || 0;
  } else if (event.type === "tool.mount.failed") {
    const label = stripAnsi(data.message || "工具清单拉取失败，工具未挂载。");
    pushUniqueLines(state.systemLogs, [label]); state.streamWarning = label;
  } else if (event.type === "tool.call.started" || event.type === "tool.call.deduplicated") {
    // Every tool_call gets exactly one row, deduplicated calls included.
    const tool = String(data.tool || "tool");
    const args = parseJsonSafe(data.args);
    const commands = Array.isArray(data.commands) ? data.commands : (Array.isArray(args?.commands) ? args.commands : []);
    const path = args?.path || data.target?.path || "", branch = args?.branch || data.target?.branch || "", query = args?.query || args?.q || args?.pattern || "";
    const kind = tool === "workspace_exec" ? "command" : classifyActionKind({ tool });
    const title = commands.length ? commands.join(" && ")
      : path ? `${tool} · ${path}` : query ? `${tool} · ${query}` : branch ? `${tool} · ${branch}` : tool;
    const existing = state.steps.find((item) => item.key === stepKeyForCall(call, event.seq));
    const step = upsertStep(state, stepKeyForCall(call, event.seq), {
      toolCallId: call, kind, eventKind, tool, query,
      ...(existing?.title?.includes(" && ") && !title.includes(" && ") ? {} : { title }),
      status: event.type === "tool.call.deduplicated" ? (data.ok === false ? "failed" : "completed") : "in_progress",
      ...(event.type === "tool.call.deduplicated" ? { callFinished: true } : {}),
      startedAt: atMs, path, branch,
      ...(event.type === "tool.call.deduplicated" ? { durationMs: data.durationMs ?? 0, finishedAt: atMs } : {}),
    });
    if (event.type === "tool.call.deduplicated") pushUniqueLines(step.lines, ["与本轮相同调用已折叠，未重复执行，复用其结果。"], step.seenLines);
    else if (data.args && tool !== "workspace_exec") pushUniqueLines(step.lines, [String(data.args)], step.seenLines);
    if (data.patch_blob_sha) pushUniqueLines(step.lines, ["patch_blob_sha: " + data.patch_blob_sha], step.seenLines);
  } else if (event.type === "tool.call.finished") {
    const tool = String(data.tool || "tool");
    const ok = Boolean(data.ok), rawTxt = ok ? (data.result || "已完成") : humanErrorText(data.error, "执行失败，请查看任务详情后重试。");
    const parsed = parseJsonSafe(data.result), key = stepKeyForCall(call, event.seq);
    const existing = state.steps.find((item) => item.key === key);
    const commands = Array.isArray(data.commands) ? data.commands : [];
    const patch = {
      toolCallId: call, eventKind, kind: existing?.kind || (tool === "workspace_exec" ? "command" : classifyActionKind({ tool })), tool,
      status: ok ? "completed" : "failed", finishedAt: atMs, callFinished: true,
      durationMs: Number.isFinite(data.durationMs) ? data.durationMs : null, durationSource: "tool", dispatchMs: Number.isFinite(data.dispatch_ms) ? data.dispatch_ms : null, runnerMs: Number.isFinite(data.runner_ms) ? data.runner_ms : null, returnMs: Number.isFinite(data.return_ms) ? data.return_ms : null,
      ...(commands.length && !existing?.title ? { title: commands.join(" && ") } : {}),
    };
    if (parsed?.after_sha || parsed?.sha || parsed?.commit_sha) patch.commitSha = String(parsed.after_sha || parsed.sha || parsed.commit_sha).slice(0, 8);
    if (data.after_sha) patch.commitSha = String(data.after_sha).slice(0, 8);
    if (parsed?.branch) patch.branch = String(parsed.branch);
    if (typeof parsed?.additions === "number") patch.additions = parsed.additions;
    if (typeof parsed?.deletions === "number") patch.deletions = parsed.deletions;
    if (data.target?.path && !existing?.path) patch.path = data.target.path;
    if (!ok && data.error) patch.error = humanErrorText(stripAnsi(data.error), "执行失败").slice(0, 160);
    const step = upsertStep(state, key, patch);
    if (!step.title) step.title = commands.length ? commands.join(" && ") : tool;
    pushUniqueLines(step.lines, [String(rawTxt).slice(0, 1200)], step.seenLines);
  } else if (event.type === "tool.approval.requested" || event.type === "tool.approval.approved" || event.type === "tool.approval.rejected" || event.type === "tool.approval.resolved") {
    const resolvedDecision = event.type === "tool.approval.resolved" ? String(data.decision || "") : "";
    const tag = event.type.endsWith("requested") ? "等待批准" : (event.type.endsWith("approved") || resolvedDecision === "approved" || resolvedDecision === "approve") ? "已批准" : resolvedDecision === "void" ? "已作废" : "已拒绝";
    const status = event.type.endsWith("requested") || event.type.endsWith("approved") ? "in_progress" : resolvedDecision === "approved" || resolvedDecision === "approve" ? "completed" : "failed";
    const commands = Array.isArray(data.commands) ? data.commands : (data.command ? [data.command] : []);
    const tool = String(data.tool || "workspace_exec");
    const existing = state.steps.find((item) => item.key === stepKeyForCall(call, event.seq));
    const baseTitle = commands.length ? commands.join(" && ") : (existing?.title?.replace(/^\[[^\]]+\]\s*/, "") || tool);
    const step = upsertStep(state, stepKeyForCall(call, event.seq), {
      toolCallId: call, eventKind, kind: tool === "workspace_exec" ? "command" : classifyActionKind({ tool }), tool,
      title: `[${tag}] ${baseTitle}`, status, startedAt: atMs,
      ...(event.type.endsWith("rejected") || event.type === "tool.approval.resolved" ? { finishedAt: atMs, durationMs: Number.isFinite(data.durationMs) ? data.durationMs : null } : {}),
    });
    if (data.patch_blob_sha) pushUniqueLines(step.lines, ["patch_blob_sha: " + data.patch_blob_sha], step.seenLines);
    if (event.type === "tool.approval.requested") { if (!Number.isFinite(state.awaitingSinceMs)) state.awaitingSinceMs = atMs; state.chatTurnState = "awaiting_approval"; } // timer: wait interval opens
    else if (Number.isFinite(state.awaitingSinceMs)) { state.timerPausedMs = (Number(state.timerPausedMs) || 0) + Math.max(0, atMs - state.awaitingSinceMs); state.awaitingSinceMs = null; if (state.chatTurnState === "awaiting_approval") state.chatTurnState = "executing"; }
  } else if (event.type === "chat.turn.finished") {
    state.chatTurnState = data.state || state.chatTurnState;
    if (data.state === "awaiting_approval") { state.finishedAt = event.at || new Date().toISOString(); state.turnFinishedAt = atMs; if (!Number.isFinite(state.awaitingSinceMs)) state.awaitingSinceMs = atMs; }
    else if (["done", "failed", "cancelled"].includes(data.state)) { state.finishedAt = event.at || new Date().toISOString(); finalizeRunningSteps(state, atMs); }
  } else if (event.type === "thought") {
    // No real reasoning duration on the event -> no Thought row at all.
    if (Number.isFinite(data.durationMs) && data.durationMs > 0) {
      upsertStep(state, `thought:${call || event.seq}`, { toolCallId: call, kind: "thought", eventKind: "plan", title: stripAnsi(data.text || ""), status: "completed", durationMs: data.durationMs, durationSource: "thought", startedAt: atMs, finishedAt: atMs });
    }
  } else if (event.type === "assistant.delta") {
    const round = Number.isSafeInteger(data.round) ? data.round : (state.streamingRound || 0);
    if (round < (state.streamingRound || 0)) return state;
    if (round > (state.streamingRound || 0)) {
      state.streamingOffset = 0;
      if (state.streamingText && !state.streamingText.endsWith("\n\n")) {
        state.streamingText += state.streamingText.endsWith("\n") ? "\n" : "\n\n";
      }
    }
    state.streamingRound = Math.max(state.streamingRound || 0, round);
    // Offset dedupe: replayed chunks must not duplicate text.
    const chunk = String(data.text || "");
    const offset = Number.isSafeInteger(data.offset) ? data.offset : null;
    let slice = chunk;
    if (offset !== null) {
      const applied = state.streamingOffset || 0;
      if (offset + chunk.length <= applied) return state;
      if (offset < applied) slice = chunk.slice(applied - offset);
      state.streamingOffset = Math.max(applied, offset + chunk.length);
    } else state.streamingOffset = (state.streamingOffset || 0) + chunk.length;
    state.streamingText = (state.streamingText || "") + slice;
  } else if (event.type === "task.spawned") {
    upsertStep(state, `spawn:${event.seq}`, { toolCallId: call, eventKind, title: `子任务 ${String(data.spawnedTaskId || "").slice(0, 12)}`, status: "completed", finishedAt: atMs });
  }
  return state;
}
export function acceptTaskEvent(state, event) { if (!state || !event || !Number.isSafeInteger(event.seq) || event.seq <= state.lastSeq) return false; reduceTaskEvent(state, event); return true; }
export function applyTaskSummary(state, summary = {}) {
  if (!state || !summary) return state;
  if (summary.customTitle || summary.instruction) state.title = summary.customTitle || summary.instruction;
  if (summary.createdAt && !state.createdAt) state.createdAt = summary.createdAt;
  if (summary.streamWarning && state.streamWarning !== summary.streamWarning) {
    state.streamWarning = stripAnsi(summary.streamWarning);
    pushUniqueLines(state.systemLogs, [state.streamWarning]);
  }
  // Frozen turns are capped by their own last event: summary
  // status/updatedAt/diff must not unfreeze, extend, or add diffStats.
  if (state.frozen) return state;
  if (summary.status) state.status = summary.status;
  if (Object.hasOwn(summary, "deployStatus")) state.deployStatus = summary.deployStatus || null;
  if (Object.hasOwn(summary, "chatTurnState") || summary.chatTurn) state.chatTurnState = chatTurnStateOf(summary);
  const stats = diffStatsOf(summary); if (stats) state.diffStats = stats;
  if (isPanelFinished(state.status, state.deployStatus, state.chatTurnState)) {
    // Only updatedAt / event-set finishedAt is a real completion time;
    // a provisional finishedAt only marks done until events arrive.
    const authoritativeEndMs = Date.parse(summary.updatedAt || (state._finishedAtProvisional ? "" : state.finishedAt) || "");
    if (Number.isFinite(authoritativeEndMs)) {
      if (state._finishedAtProvisional || !state.finishedAt || authoritativeEndMs > Date.parse(state.finishedAt)) state.finishedAt = new Date(authoritativeEndMs).toISOString();
      state._finishedAtProvisional = false;
    } else if (!state.finishedAt) { state.finishedAt = new Date().toISOString(); state._finishedAtProvisional = true; }
    const knownEndMs = Number.isFinite(authoritativeEndMs) ? authoritativeEndMs : state.turnFinishedAt;
    finalizeRunningSteps(state, Math.max(state.turnStartedAt || 0, Number.isFinite(knownEndMs) ? knownEndMs : Date.now()));
    if (!Number.isFinite(knownEndMs)) state.turnFinishedAt = null; // end still unknown; events will set it
  } else {
    state.finishedAt = null;
    state.turnFinishedAt = null;
    state._finishedAtProvisional = false;
  }
  return state;
}
export function createWorkSummary({ api, getRepo, onTaskEvent, onListChanged, EventSourceImpl = globalThis.EventSource } = {}) {
  // Keyed by taskId + turnId: each turn owns its state and host element.
  const states = new Map(), hosts = new Map(), openState = new Map(), openStepsByKey = new Map();
  const currentTurnByTask = new Map(), seqByTask = new Map(), repoByTask = new Map();
  let timer = null;
  const keyOf = (taskId, turnId = "") => taskId + "\u0000" + (turnId || "");
  const currentKey = (taskId) => keyOf(taskId, currentTurnByTask.get(taskId) || "");
  const stateFor = (taskId, turnId) => states.get(turnId === undefined ? currentKey(taskId) : keyOf(taskId, turnId));
  // Only the current turn ticks.
  const isCurrentState = (s) => !s.frozen && s.turnId === (currentTurnByTask.get(s.taskId) || "");
  const hasActiveWork = () => { for (const s of states.values()) if (isCurrentState(s) && (s.stage || s.steps.some((st) => st.status === "in_progress"))) return true; return false; };
  function stopTimerIfIdle() { if (timer && !hasActiveWork()) { clearInterval(timer); timer = null; } }
  function renderHost(taskId, turnId) {
    const key = turnId === undefined ? currentKey(taskId) : keyOf(taskId, turnId);
    const host = hosts.get(key), state = states.get(key);
    if (!host || !state) return;
    if (!state.steps.length && !state.stage) { host.hidden = true; return; }
    host.hidden = false;
    const isCurrent = key === currentKey(taskId);
    const isRunning = isCurrent && isPanelRunning(state.status, state.deployStatus, state.chatTurnState);
    const onStop = isRunning && api?.cancel ? () => api.cancel(taskId, state.repo).then(() => {
      applyTaskSummary(state, { status: "CANCELLED", updatedAt: new Date().toISOString() });
      streams.close?.(taskId); renderHost(taskId, state.turnId); stopTimerIfIdle(); onListChanged?.();
    }).catch(() => {}) : null;
    let openSteps = openStepsByKey.get(key); if (!openSteps) { openSteps = new Set(); openStepsByKey.set(key, openSteps); }
    patchSummaryNode(host, state, { onStop, openSteps });
  }
  function ensureTimer() {
    if (timer || typeof setInterval !== "function" || !hasActiveWork()) return;
    timer = setInterval(() => {
      if (!hasActiveWork()) { stopTimerIfIdle(); return; }
      for (const [key, state] of states) {
        if (!isCurrentState(state) || !(state.stage || state.steps.some((s) => s.status === "in_progress"))) continue;
        const host = hosts.get(key);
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
    // Resume after the watermark, never after=0.
    urlFor: (taskId, repo, afterSeq, opts) => api.taskEventsUrl(taskId, repo, Number.isSafeInteger(afterSeq) ? afterSeq : (seqByTask.get(taskId) || 0), opts),
    EventSourceImpl,
    onEvent: (taskId, event) => receiveEvent(taskId, event),
    onEnd: (taskId) => { const state = stateFor(taskId); if (state) { applyTaskSummary(state, { updatedAt: new Date().toISOString() }); renderHost(taskId, state.turnId); stopTimerIfIdle(); } onListChanged?.(); },
    onWarning: (taskId, message) => { const state = stateFor(taskId); if (state) { applyTaskSummary(state, { streamWarning: message }); renderHost(taskId, state.turnId); } },
  });
  function ensureState(taskId, turnId, summary = {}) {
    const key = keyOf(taskId, turnId);
    if (!states.has(key)) {
      states.set(key, createTaskState({ ...summary, taskId, repo: summary.repo || repoByTask.get(taskId) || "", turnId }));
    }
    return states.get(key);
  }
  const routeState = createEventRouter({ states, ensureState, currentTurnId: (id) => currentTurnByTask.get(id) || "" });
  // opts.replay: stored-log replay — never defaults to the current
  // turn and fires no live side effects (refetch/host mounting).
  function receiveEvent(taskId, event, { replay = false } = {}) {
    if (!event || !Number.isSafeInteger(event.seq)) return false;
    if (event.seq <= (seqByTask.get(taskId) || 0)) return false;
    seqByTask.set(taskId, event.seq);
    const state = routeState(taskId, event, { replay });
    // reduceTaskEvent owns state.lastSeq and drops seq <= lastSeq as a
    // replay; pre-setting it here would make every event dedupe itself
    // and no step (or stop button) would ever render.
    reduceTaskEvent(state, event);
    // Late live event on a frozen turn extends + re-freezes its end.
    if (state.frozen) freezeTurnState(state, Math.max(state.turnFinishedAt || 0, Date.parse(event.at || "") || 0) || state.turnFinishedAt);
    if (event.type === "assistant.delta") return true;
    if (!replay && REFRESH_TYPES.has(event.type)) onTaskEvent?.(taskId, state.repo, event);
    renderHost(taskId, state.turnId);
    if (hasActiveWork()) ensureTimer(); else stopTimerIfIdle();
    return true;
  }
  // New turn: freeze the previous row, start fresh from origin.
  function resetTurn(taskId, opts = {}) {
    streams.close?.(taskId);
    const turnId = String(opts.turnId || "");
    const startedAt = Number.isFinite(opts.startedAt) ? opts.startedAt : Date.now();
    const previous = stateFor(taskId);
    if (previous && previous.turnId !== turnId) {
      const stillRunning = previous.steps.some((st) => st.status === "in_progress")
        && !isPanelFinished(previous.status, previous.deployStatus, previous.chatTurnState);
      if (!stillRunning && previous.steps.length) freezeTurnState(previous, previous.turnFinishedAt);
      renderHost(taskId, previous.turnId);
    }
    currentTurnByTask.set(taskId, turnId);
    const state = ensureState(taskId, turnId);
    state.steps = []; state.lines = []; state.systemLogs = []; state.streamWarning = null; state.stage = null;
    state.execCommandCounts = {}; state.startedCommandKeys = {}; state.seenLogBatches = new Set();
    state.frozen = false; state.legacy = false; state._turnOriginMs = startedAt;
    state.turnStartedAt = startedAt; state.turnFinishedAt = null; state.timerPausedMs = 0; state.awaitingSinceMs = null;
    state.finishedAt = null; state._finishedAtProvisional = false; state.status = "RUNNING"; state.chatTurnState = "planning";
    state.streamingText = ""; state.streamingRound = 0; state.streamingOffset = 0; state.diffStats = null;
    openState.delete(keyOf(taskId, turnId)); openStepsByKey.delete(keyOf(taskId, turnId));
    hosts.delete(keyOf(taskId, turnId));
    stopTimerIfIdle();
  }
  function mount(taskId, hostEl, turnId) {
    if (!taskId || !hostEl) return null;
    const key = turnId === undefined ? currentKey(taskId) : keyOf(taskId, turnId);
    hosts.set(key, hostEl);
    renderHost(taskId, turnId);
    return hostEl;
  }
  function createHost(taskId, turnId) {
    const key = turnId === undefined ? currentKey(taskId) : keyOf(taskId, turnId);
    const existing = hosts.get(key);
    if (existing) { renderHost(taskId, turnId); return existing; }
    const state = states.get(key) || { steps: [] };
    const host = renderWorkSummary(state, { open: Boolean(openState.get(key)) });
    host.hidden = !state.steps?.length && !state.stage;
    host.addEventListener?.("toggle", () => openState.set(key, Boolean(host.open)));
    mount(taskId, host, turnId);
    return host;
  }
  function track(summary, { resubscribe = false, subscribe = true } = {}) {
    if (!summary?.taskId || !summary.repo) return null;
    repoByTask.set(summary.taskId, summary.repo);
    const turnId = String(summary.turnId || summary.lastTurnId || currentTurnByTask.get(summary.taskId) || "");
    if (!currentTurnByTask.has(summary.taskId) || summary.turnId || summary.lastTurnId) currentTurnByTask.set(summary.taskId, turnId);
    const state = ensureState(summary.taskId, turnId, summary);
    applyTaskSummary(state, summary);
    if (subscribe && api?.taskEventsUrl) streams.open(summary.taskId, summary.repo, { restart: resubscribe, afterSeq: seqByTask.get(summary.taskId) || 0, live: CHAT_TURN_ACTIVE.has(state.chatTurnState) || state.chatTurnState === "awaiting_approval" });
    renderHost(summary.taskId, turnId);
    if (hasActiveWork()) ensureTimer(); else stopTimerIfIdle();
    return state;
  }
  function refresh(summary, { resubscribe = false } = {}) {
    if (!summary?.taskId || !summary.repo) return;
    const turnId = String(summary.turnId || summary.lastTurnId || currentTurnByTask.get(summary.taskId) || "");
    if (!states.has(keyOf(summary.taskId, turnId))) { track(summary, { resubscribe }); return; }
    repoByTask.set(summary.taskId, summary.repo);
    applyTaskSummary(states.get(keyOf(summary.taskId, turnId)), summary);
    if (resubscribe && api?.taskEventsUrl) streams.open(summary.taskId, summary.repo, { restart: true, afterSeq: seqByTask.get(summary.taskId) || 0, live: true });
    renderHost(summary.taskId, turnId);
    stopTimerIfIdle();
  }
  // Approval click: summary ticks immediately, stream opens BEFORE the decision POST.
  function resumeApproval(taskId, { repo = "", turnId = "", toolCallIds = [], commands = [], startedAt = Date.now() } = {}) {
    if (!taskId) return null;
    const targetRepo = repo || repoByTask.get(taskId) || ""; if (targetRepo) repoByTask.set(taskId, targetRepo);
    const tid = String(turnId || currentTurnByTask.get(taskId) || ""); if (tid) currentTurnByTask.set(taskId, tid);
    const state = resumeApprovalState(ensureState(taskId, tid, { repo: targetRepo }), { toolCallIds, commands, startedAt, upsertStep });
    if (targetRepo && api?.taskEventsUrl) streams.open(taskId, targetRepo, { restart: true, afterSeq: seqByTask.get(taskId) || 0, live: true });
    renderHost(taskId, tid); ensureTimer(); return state;
  }
  function settleApproval(taskId, { turnId = "" } = {}) {
    if (!taskId) return null;
    const tid = String(turnId || currentTurnByTask.get(taskId) || ""), state = stateFor(taskId, tid);
    if (!state) return null;
    settleApprovalState(state); renderHost(taskId, tid); stopTimerIfIdle(); return state;
  }
  async function clearFinishedTasks(repo) {
    const target = repo || getRepo?.() || "";
    if (!target || !api?.clearFinishedTasks) return { deleted: 0 };
    const result = await api.clearFinishedTasks(target);
    for (const [key, s] of states) {
      if (s.repo === target && isPanelFinished(s.status, s.deployStatus, s.chatTurnState)) {
        streams.close?.(s.taskId); states.delete(key); hosts.delete(key); openState.delete(key);
      }
    }
    stopTimerIfIdle(); onListChanged?.();
    return result;
  }
  const hydrator = createHistoryHydrator({
    ensureState, renderHost, reduce: reduceTaskEvent,
    getSeq: (taskId) => seqByTask.get(taskId) || 0,
    setSeq: (taskId, seq) => seqByTask.set(taskId, seq),
    setCurrentTurn: (taskId, turnId) => currentTurnByTask.set(taskId, turnId),
    currentTurnId: (taskId) => currentTurnByTask.get(taskId) || "",
  });
  // Rebuild/freeze historical turns from the stored event log.
  function hydrate(taskId, events, messages = [], opts = {}) {
    if (opts.repo) repoByTask.set(taskId, opts.repo);
    const result = hydrator.hydrate(taskId, events, messages, opts);
    if (hasActiveWork()) ensureTimer(); else stopTimerIfIdle();
    return result;
  }
  return {
    track, refresh, event: receiveEvent, resetTurn, mount, createHost, hydrate, clearFinishedTasks, resumeApproval, settleApproval, clearLabel: () => t("bgClearFinishedBtn"),
    has: (taskId, turnId) => Boolean(stateFor(taskId, turnId)),
    state: (taskId, turnId) => stateFor(taskId, turnId),
    currentTurnId: (taskId) => currentTurnByTask.get(taskId) || "",
    // Only real tool_call rows count as work.
    hasWork: (taskId, turnId) => { const st = stateFor(taskId, turnId); return Boolean(st?.stage || st?.steps?.some((step) => step.toolCallId)); },
    lastSeq: (taskId) => seqByTask.get(taskId) || 0,
    close: (taskId) => streams.close?.(taskId),
    closeAll: () => { streams.closeAll?.(); if (timer) { clearInterval(timer); timer = null; } states.clear(); hosts.clear(); openState.clear(); openStepsByKey.clear(); currentTurnByTask.clear(); seqByTask.clear(); },
    discover: async () => {},
  };
}
