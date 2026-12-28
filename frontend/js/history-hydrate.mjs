// History hydration for reopened conversations.
//
// Opening an old chat used to restore only the messages; the per-turn
// work-summary rows were rebuilt lazily by the next send's SSE replay
// from after=0, and turn-less legacy events routed into the CURRENT
// turn, dragging its timer origin back across the whole conversation
// (the 251-minute summary). Hydration is now explicit: the loader
// fetches the stored event log once, groups it by owning turn, freezes
// every historical turn at its last event, and advances the seq
// watermark so the next turn's stream resumes after the replayed log.
//
// Ownership of an event without data.turnId, in order:
//   1. the turn that owns its toolCallId (runner command/output batches
//      carry no turnId but belong to a tool call that does),
//   2. the messages turn whose time window contains the event,
//   3. the independent legacy bucket (taskId + "__legacy__"), which is
//      labelled as history and never timed.
// A replayed event NEVER falls through to the current turn.

export const LEGACY_TURN_ID = "__legacy__";
// How far outside a message window an event may sit and still belong to
// that turn (client/server clock skew, user message stamped at send,
// assistant message stamped at completion).
export const WINDOW_TOLERANCE_MS = 5 * 60 * 1000;
// An event earlier than the current turn's origin by more than this is
// history, not this turn, however it was delivered.
import { ORIGIN_TOLERANCE_MS } from "./summary-format.mjs";
export { ORIGIN_TOLERANCE_MS };

const toolCallIdOf = (data = {}) => String(data.toolCallId || data.tool_call_id || "").trim();
const eventAtMs = (event) => {
  const ms = Date.parse(event?.at || "");
  return Number.isFinite(ms) ? ms : null;
};

// One window per turnId seen in the restored messages: from the turn's
// earliest message (the user send) to its latest (the assistant reply).
// Turns without any parseable timestamp get no window.
export function turnWindowsFromMessages(messages = []) {
  const byTurn = new Map();
  for (const msg of Array.isArray(messages) ? messages : []) {
    const turnId = String(msg?.turnId || "");
    const atMs = Date.parse(msg?.at || "");
    if (!turnId || !Number.isFinite(atMs)) continue;
    const win = byTurn.get(turnId) || { turnId, startMs: atMs, endMs: atMs };
    win.startMs = Math.min(win.startMs, atMs);
    win.endMs = Math.max(win.endMs, atMs);
    byTurn.set(turnId, win);
  }
  return [...byTurn.values()].sort((a, b) => a.startMs - b.startMs);
}

// The turn whose window contains atMs; exact containment beats the
// tolerance band, and inside the band the nearest window wins.
export function turnIdForWindow(windows, atMs) {
  if (!Number.isFinite(atMs) || !windows?.length) return "";
  let best = "", bestDistance = Infinity;
  for (const win of windows) {
    if (atMs >= win.startMs && atMs <= win.endMs) return win.turnId;
    const distance = atMs < win.startMs ? win.startMs - atMs : atMs - win.endMs;
    if (distance <= WINDOW_TOLERANCE_MS && distance < bestDistance) {
      best = win.turnId;
      bestDistance = distance;
    }
  }
  return best;
}

// Group a stored event log by owning turn, preserving seq order inside
// each group. This is the single grouping implementation; hydrate()
// below is its production caller.
export function groupEventsByTurn(events = [], messages = []) {
  const sorted = [...(Array.isArray(events) ? events : [])]
    .filter((event) => event && Number.isSafeInteger(event.seq))
    .sort((a, b) => a.seq - b.seq);
  // Pass 1: toolCallId -> owning turn, from events that carry both.
  const ownerByCall = new Map();
  for (const event of sorted) {
    const turnId = String(event.data?.turnId || "");
    const call = toolCallIdOf(event.data || {});
    if (turnId && call && !ownerByCall.has(call)) ownerByCall.set(call, turnId);
  }
  const windows = turnWindowsFromMessages(messages);
  const groups = new Map();
  for (const event of sorted) {
    const call = toolCallIdOf(event.data || {});
    const turnId = String(event.data?.turnId || "")
      || (call ? ownerByCall.get(call) || "" : "")
      || turnIdForWindow(windows, eventAtMs(event))
      || LEGACY_TURN_ID;
    if (!groups.has(turnId)) groups.set(turnId, []);
    groups.get(turnId).push(event);
  }
  return groups;
}

// Freeze one historical turn in place: finishedAt is its last event's
// timestamp (never now), still-running steps are closed out at that
// instant, and the label stops growing. A later genuinely-live event
// for the same turn may extend the end via refreezeAt, but the row
// stays frozen and untimed by the wall clock.
export function freezeTurnState(state, endMs) {
  if (!state) return state;
  const end = Number.isFinite(endMs) ? endMs
    : (Number.isFinite(state.turnFinishedAt) ? state.turnFinishedAt : state.turnStartedAt);
  state.frozen = true; state.stage = null;
  if (state.turnId === LEGACY_TURN_ID) state.legacy = true;
  if (Number.isFinite(end)) {
    state.turnFinishedAt = end;
    state.finishedAt = new Date(end).toISOString();
    state._finishedAtProvisional = false;
    const failed = state.status === "FAILED" || state.status === "TIMED_OUT";
    for (const step of state.steps) {
      if (step.status !== "in_progress") continue;
      step.status = failed ? "failed" : "completed";
      step.finishedAt = end;
      if (step.durationMs === null && step.startedAt) {
        step.durationMs = Math.max(0, end - step.startedAt);
      }
    }
  }
  return state;
}

// Live/replay event routing against the work summary's state map:
// explicit data.turnId first, then the turn owning the toolCallId,
// then a frozen turn whose time window contains the event. What
// remains is history — replayed events and events predating the
// current turn's origin go to the legacy bucket, NEVER the current
// turn; only a genuinely live, unattributed event joins current.
export function createEventRouter({ states, ensureState, currentTurnId }) {
  return function routeState(taskId, event, { replay = false } = {}) {
    const turnId = String(event?.data?.turnId || "");
    if (turnId) return ensureState(taskId, turnId);
    const call = toolCallIdOf(event?.data || {});
    const atMs = eventAtMs(event);
    for (const state of states.values()) {
      if (state.taskId === taskId && call && state.steps.some((st) => st.toolCallId === call)) return state;
    }
    if (atMs !== null) {
      for (const state of states.values()) {
        if (state.taskId !== taskId || state.legacy || !state.frozen) continue;
        if (Number.isFinite(state.turnStartedAt) && Number.isFinite(state.turnFinishedAt)
          && atMs >= state.turnStartedAt - ORIGIN_TOLERANCE_MS
          && atMs <= state.turnFinishedAt + ORIGIN_TOLERANCE_MS) return state;
      }
    }
    const current = ensureState(taskId, currentTurnId(taskId) || "");
    const originMs = Number.isFinite(current._turnOriginMs) ? current._turnOriginMs : current.turnStartedAt;
    const predatesCurrent = atMs !== null && Number.isFinite(originMs) && atMs < originMs - ORIGIN_TOLERANCE_MS;
    if (replay || predatesCurrent) return ensureState(taskId, LEGACY_TURN_ID);
    return current;
  };
}

// Hydration orchestration against the work summary's internals, passed
// in as ctx so this module stays free of DOM and stream ownership:
//   ensureState(taskId, turnId, summary) -> state
//   reduce(state, event)
//   renderHost(taskId, turnId)
//   getSeq(taskId) / setSeq(taskId, seq)
//   setCurrentTurn(taskId, turnId)
//   currentTurnId(taskId)
export function createHistoryHydrator(ctx) {
  // hydrate(taskId, events, messages, { repo, liveTurnId })
  // Rebuilds one frozen summary state per historical turn (plus the
  // legacy bucket when turn-less events cannot be attributed), sets
  // the current turn to the latest historical turn (or liveTurnId),
  // and advances the seq watermark past the whole replayed log so the
  // next turn's SSE opens with after=<watermark>, not after=0.
  // liveTurnId names a turn that is still running / awaiting approval:
  // it is rebuilt but NOT frozen. Returns { turnIds, legacyTurnId,
  // lastSeq } for host mounting, or null when there is nothing to do.
  function hydrate(taskId, events, messages = [], { repo = "", liveTurnId = "" } = {}) {
    if (!taskId || !Array.isArray(events) || !events.length) return null;
    const groups = groupEventsByTurn(events, messages);
    if (!groups.size) return null;
    let maxSeq = ctx.getSeq(taskId) || 0;
    const turnIds = [];
    for (const [turnId, group] of groups) {
      const state = ctx.ensureState(taskId, turnId, { repo });
      let lastAtMs = null;
      for (const event of group) {
        maxSeq = Math.max(maxSeq, event.seq);
        const atMs = eventAtMs(event);
        if (atMs !== null) lastAtMs = lastAtMs === null ? atMs : Math.max(lastAtMs, atMs);
        // assistant.delta text is already restored as messages; folding
        // it again only rebuilds a streaming buffer nobody renders.
        if (event.type !== "assistant.delta") ctx.reduce(state, event);
        else if (event.seq > state.lastSeq) state.lastSeq = event.seq;
      }
      if (turnId !== liveTurnId) freezeTurnState(state, lastAtMs);
      turnIds.push(turnId);
      ctx.renderHost(taskId, turnId);
    }
    ctx.setSeq(taskId, maxSeq);
    const latestTurnId = liveTurnId || [...turnIds].reverse().find((id) => id !== LEGACY_TURN_ID) || "";
    if (latestTurnId) ctx.setCurrentTurn(taskId, latestTurnId);
    return {
      turnIds,
      legacyTurnId: groups.has(LEGACY_TURN_ID) ? LEGACY_TURN_ID : "",
      lastSeq: maxSeq,
    };
  }
  return { hydrate };
}

// Mount each hydrated turn's summary host into its assistant bubble
// (above the message body, matching the live-turn placement). The
// legacy bucket has no turn bubble of its own: it hangs on the first
// assistant bubble, where the pre-turnId history belongs. Turns with
// no rendered bubble (e.g. an unanswered user message) are skipped;
// their state stays keyed and renders if a host is created later.
export function mountHistoryHosts({ doc = globalThis.document, workSummary, taskId, turnIds = [], legacyTurnId = "" } = {}) {
  if (!doc?.querySelector || !workSummary || !taskId) return [];
  const mounted = [];
  const attach = (turnId, bubble) => {
    if (!bubble || !workSummary.hasWork(taskId, turnId)) return;
    const host = workSummary.createHost(taskId, turnId);
    if (host && host.parentElement !== bubble) bubble.querySelector?.(".msg-body")?.before?.(host);
    if (host) mounted.push(turnId);
  };
  // Legacy first: it predates every turn row sharing its bubble.
  if (legacyTurnId) attach(legacyTurnId, doc.querySelector("#conversation .message.assistant"));
  for (const turnId of turnIds) {
    if (turnId === LEGACY_TURN_ID) continue;
    const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(turnId) : turnId.replace(/["\\]/g, "\\$&");
    attach(turnId, doc.querySelector(`#conversation .message.assistant[data-turn-id="${escaped}"]`));
  }
  return mounted;
}
