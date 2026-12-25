export function startStepTiming(steps, stepId, nowMs = Date.now()) {
  const iso = new Date(nowMs).toISOString();
  return (Array.isArray(steps) ? steps : []).map((s) =>
    s.id === stepId ? { ...s, status: "in_progress", startedAt: s.startedAt || iso } : s
  );
}

export function completeStepTiming(step, patch = {}, nowMs = Date.now()) {
  const startedMs = Date.parse(step?.startedAt || "");
  const hasStart = Number.isFinite(startedMs);
  const durationMs = hasStart ? Math.max(1, nowMs - startedMs) : null;
  return {
    ...step,
    ...patch,
    status: patch.status || "completed",
    ...(hasStart
      ? { startedAt: step.startedAt, endedAt: new Date(nowMs).toISOString(), durationMs }
      : { endedAt: new Date(nowMs).toISOString() }),
  };
}

export function computeTaskTimings(task, extra = {}, nowMs = Date.now()) {
  const steps = Array.isArray(task?.steps) ? task.steps : [];
  const findDur = (id) => {
    const s = steps.find((x) => x.id === id);
    return Number.isFinite(s?.durationMs) && s.durationMs > 0 ? s.durationMs : null;
  };
  const modelSteps = steps.filter(
    (s) => (s.source === "model" || s.source === "longdoc") && Number.isFinite(s.durationMs) && s.durationMs > 0
  );
  const modelMs = modelSteps.reduce((sum, step) => sum + step.durationMs, 0);
  const createdMs = Date.parse(task?.createdAt || "");
  const prev = task?.timings && typeof task.timings === "object" ? task.timings : {};
  const terminal = [
    "AWAITING_APPROVAL",
    "DELIVERED",
    "FAILED",
    "BLOCKED",
    "CANCELLED",
    "TIMED_OUT",
    "PARTIALLY_DELIVERED",
    "EXPIRED",
  ].includes(task?.status);
  const updatedMs = Date.parse(task?.updatedAt || "");
  const endMs = terminal && Number.isFinite(updatedMs) ? updatedMs : nowMs;
  const cleanPrev = Object.fromEntries(
    Object.entries(prev).filter(([key, value]) => !/Ms$/.test(key) || (Number.isFinite(value) && value > 0))
  );
  const cleanExtra = Object.fromEntries(
    Object.entries(extra).filter(([key, value]) => !/Ms$/.test(key) || (Number.isFinite(value) && value > 0))
  );
  const totalMs = Number.isFinite(createdMs)
    ? Math.max(1, endMs - createdMs)
    : (Number.isFinite(prev.totalMs) && prev.totalMs > 0 ? prev.totalMs : null);
  return {
    ...cleanPrev,
    ...(findDur("server-branch") !== null ? { branchMs: findDur("server-branch") } : {}),
    ...(modelMs > 0 ? { executeMs: modelMs } : {}),
    ...(findDur("server-verification") !== null ? { ciMs: findDur("server-verification") } : {}),
    ...(findDur("server-pr") !== null ? { prMs: findDur("server-pr") } : {}),
    ...(totalMs !== null ? { totalMs } : {}),
    ...cleanExtra,
  };
}
