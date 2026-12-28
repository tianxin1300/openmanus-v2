// Single server truth for one chat turn's work duration.
//
// The clock starts when the turn is enqueued on the server. Time spent
// waiting for the user to approve a card is not work time; everything
// else is, including the approved execution and the report round after
// it. Live rendering, replay and the finished event all read these
// same numbers, so the three can never disagree by a few seconds.
const finiteMs = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);
const nonNegative = (value) => Math.max(0, Number(value) || 0);

export function newTurnTiming(startedAtMs = Date.now(), state = "queued") {
  const started = finiteMs(startedAtMs) || Date.now();
  const parked = state === "awaiting_approval";
  const terminal = ["done", "failed", "cancelled"].includes(state);
  return {
    startedAtMs: started,
    activeMs: 0,
    awaitingMs: 0,
    finishedAtMs: terminal ? started : null,
    workDurationMs: 0,
    segmentStartedAtMs: parked || terminal ? null : started,
    awaitingSinceMs: parked ? started : null,
  };
}

// Normalize a stored timing (or synthesize one for a legacy turn from
// its server startedAt) without ever inventing client-side time.
export function normalizeTurnTiming(chatTurn = {}, nowMs = Date.now()) {
  const raw = chatTurn?.timing && typeof chatTurn.timing === "object" ? chatTurn.timing : null;
  if (!raw) {
    const started = finiteMs(Date.parse(chatTurn?.startedAt || "")) || nowMs;
    const timing = newTurnTiming(started, chatTurn?.state || "queued");
    if (chatTurn?.state === "awaiting_approval") {
      const since = finiteMs(Date.parse(chatTurn?.awaitingSince || "")) || started;
      timing.activeMs = Math.max(0, since - started);
      timing.awaitingSinceMs = since;
      timing.workDurationMs = timing.activeMs;
    } else if (["done", "failed", "cancelled"].includes(chatTurn?.state)) {
      const finished = finiteMs(Date.parse(chatTurn?.updatedAt || "")) || started;
      timing.activeMs = Math.max(0, finished - started);
      timing.finishedAtMs = finished;
      timing.workDurationMs = timing.activeMs;
      timing.segmentStartedAtMs = null;
    }
    return timing;
  }
  return {
    startedAtMs: finiteMs(raw.startedAtMs) || finiteMs(Date.parse(chatTurn?.startedAt || "")) || nowMs,
    activeMs: nonNegative(raw.activeMs),
    awaitingMs: nonNegative(raw.awaitingMs),
    finishedAtMs: finiteMs(raw.finishedAtMs),
    workDurationMs: nonNegative(raw.workDurationMs),
    segmentStartedAtMs: finiteMs(raw.segmentStartedAtMs),
    awaitingSinceMs: finiteMs(raw.awaitingSinceMs),
  };
}

function foldActive(timing, nowMs) {
  const segment = finiteMs(timing.segmentStartedAtMs);
  return {
    ...timing,
    activeMs: nonNegative(timing.activeMs) + (segment ? Math.max(0, nowMs - segment) : 0),
    segmentStartedAtMs: null,
  };
}

// Park on an approval card: work clock stops, wait clock starts.
export function parkTurnTiming(chatTurn, nowMs = Date.now()) {
  const timing = foldActive(normalizeTurnTiming(chatTurn, nowMs), nowMs);
  return {
    ...timing,
    awaitingSinceMs: finiteMs(timing.awaitingSinceMs) || nowMs,
    finishedAtMs: null,
    workDurationMs: timing.activeMs,
  };
}

// Approval decision entry (approve, reject or void): the wait ends at
// the decision instant and the work clock resumes, so the approved
// execution itself counts as work.
export function decideTurnTiming(chatTurn, nowMs = Date.now()) {
  const timing = normalizeTurnTiming(chatTurn, nowMs);
  const since = finiteMs(timing.awaitingSinceMs);
  const folded = since ? timing : foldActive(timing, nowMs);
  return {
    ...folded,
    awaitingMs: nonNegative(timing.awaitingMs) + (since ? Math.max(0, nowMs - since) : 0),
    awaitingSinceMs: null,
    segmentStartedAtMs: nowMs,
    finishedAtMs: null,
    workDurationMs: folded.activeMs,
  };
}

// Terminal settle: freeze both clocks. workDurationMs is the one
// number the summary line renders, live and on replay alike.
export function finishTurnTiming(chatTurn, nowMs = Date.now()) {
  const timing = normalizeTurnTiming(chatTurn, nowMs);
  if (timing.finishedAtMs) return timing;
  const since = finiteMs(timing.awaitingSinceMs);
  const folded = foldActive(timing, nowMs);
  return {
    ...folded,
    awaitingMs: nonNegative(timing.awaitingMs) + (since ? Math.max(0, nowMs - since) : 0),
    awaitingSinceMs: null,
    finishedAtMs: nowMs,
    workDurationMs: folded.activeMs,
  };
}

// Manual retry reopens the same turn: keep the original start and the
// accumulated work, clear the terminal stamp, resume the work clock.
export function reopenTurnTiming(chatTurn, nowMs = Date.now()) {
  const timing = normalizeTurnTiming(chatTurn, nowMs);
  return {
    ...timing,
    finishedAtMs: null,
    awaitingSinceMs: null,
    segmentStartedAtMs: nowMs,
    workDurationMs: timing.activeMs,
  };
}

// Flat numeric fields for chat.turn.finished. The event sanitizer
// keeps at most 24 keys and flattens nested objects, so timing rides
// as top-level numbers, never as a nested object.
export function flatTimingFields(chatTurn, nowMs = Date.now()) {
  const timing = normalizeTurnTiming(chatTurn, nowMs);
  const liveActive = timing.activeMs + (timing.segmentStartedAtMs ? Math.max(0, nowMs - timing.segmentStartedAtMs) : 0);
  return {
    timingStartedAtMs: timing.startedAtMs,
    timingActiveMs: Math.round(liveActive),
    timingAwaitingMs: Math.round(timing.awaitingMs + (timing.awaitingSinceMs ? Math.max(0, nowMs - timing.awaitingSinceMs) : 0)),
    timingFinishedAtMs: timing.finishedAtMs,
    serverWorkDurationMs: Math.round(timing.finishedAtMs ? timing.workDurationMs : liveActive),
  };
}
