const STOP_STATES = new Set(["AWAITING_APPROVAL", "DELIVERED", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT", "PARTIALLY_DELIVERED", "EXPIRED"]);

export async function withStepHeartbeat({
  task, step, save, read, intervalMs = 15000, timeoutMs = 60000,
}, run) {
  const controller = new AbortController();
  let active = true;
  let timer = null;
  let timeoutTimer = null;
  let lastProgressAt = Date.now();
  let heartbeat = Promise.resolve();
  let rejectStopped;
  let rejectTimedOut;
  const stopped = new Promise((_, reject) => { rejectStopped = reject; });
  const timedOut = new Promise((_, reject) => { rejectTimedOut = reject; });
  const armIdleTimeout = () => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (!active) return;
    const waitMs = Math.max(1, timeoutMs - (Date.now() - lastProgressAt));
    timeoutTimer = setTimeout(() => {
      if (!active) return;
      const idleMs = Date.now() - lastProgressAt;
      if (idleMs < timeoutMs) { armIdleTimeout(); return; }
      controller.abort();
      rejectTimedOut(new Error("step_timeout"));
    }, waitMs);
  };
  const reportProgress = () => {
    if (!active) return;
    lastProgressAt = Date.now();
    armIdleTimeout();
  };
  armIdleTimeout();
  const beat = () => {
    if (!active) return;
    heartbeat = heartbeat.then(async () => {
      if (!active) return;
      const current = await read();
      if (!current || STOP_STATES.has(current.status)) {
        controller.abort();
        rejectStopped(new Error("task_cancelled"));
        return;
      }
      Object.assign(task, current);
      const at = new Date().toISOString();
      const updated = await save({
        heartbeatAt: at,
        heartbeatStep: step,
        heartbeatDetail: "模型仍在处理当前步骤",
      });
      if (updated) Object.assign(task, updated);
    }).catch((error) => {
      if (!active) return;
      controller.abort();
      rejectStopped(error instanceof Error ? error : new Error("step_heartbeat_failed"));
    });
    timer = setTimeout(beat, intervalMs);
  };
  timer = setTimeout(beat, intervalMs);
  try {
    const running = Promise.resolve().then(() => run(controller.signal, { reportProgress }));
    return await Promise.race([running, timedOut, stopped]);
  } finally {
    active = false;
    if (timer) clearTimeout(timer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    await heartbeat;
  }
}

export async function completeWithStepHeartbeat({
  task, step, save, read, provider, messages, timeoutMs = 60000, intervalMs = 15000,
}, options = {}) {
  const run = (switchProviderOrKey) => withStepHeartbeat({
    task, step, save, read, timeoutMs, intervalMs,
  }, (signal, ctx) => provider.complete(messages, {
    ...options,
    timeoutMs,
    signal,
    switchProviderOrKey,
    onProgress: () => ctx?.reportProgress?.(),
  }));
  const firstSwitch = options.switchProviderOrKey === true;
  const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
  try {
    return await run(firstSwitch);
  } catch (error) {
    if (error?.message === "task_cancelled" || error?.message === "step_heartbeat_failed") throw error;
    if (!/timeout|provider_/i.test(String(error?.code || error?.message || ""))) throw error;
    const shouldSwitch = options.allowSwitch !== false;
    if (!shouldSwitch) {
      const failure = new Error("模型在当前步骤连续 " + timeoutSec + " 秒无进展，尚未切换其他模型。");
      failure.code = "step_timeout"; failure.detail = String(error?.detail || error?.message || ""); failure.attemptCount = error?.attemptCount || 0; failure.switched = false;
      throw failure;
    }
    try {
      return await run(true);
    } catch (retryError) {
      if (retryError?.message === "task_cancelled") throw retryError;
      const failure = new Error("模型在当前步骤连续 " + timeoutSec + " 秒无进展，已尝试切换可用模型重试但仍失败。");
      failure.code = "step_timeout"; failure.detail = String(retryError?.detail || retryError?.message || ""); failure.attemptCount = retryError?.attemptCount || 0; failure.switched = true;
      throw failure;
    }
  }
}
