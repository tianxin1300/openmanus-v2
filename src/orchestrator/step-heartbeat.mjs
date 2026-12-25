const STOP_STATES = new Set(["AWAITING_APPROVAL", "DELIVERED", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT", "PARTIALLY_DELIVERED"]);

export async function withStepHeartbeat({
  task, step, save, read, intervalMs = 15000, timeoutMs = 60000,
}, run) {
  const controller = new AbortController();
  let active = true;
  let timer = null;
  let timeoutTimer = null;
  let heartbeat = Promise.resolve();
  let rejectStopped;
  const stopped = new Promise((_, reject) => { rejectStopped = reject; });
  const timedOut = new Promise((_, reject) => {
    timeoutTimer = setTimeout(() => {
      controller.abort();
      reject(new Error("step_timeout"));
    }, timeoutMs);
  });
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
    const running = Promise.resolve().then(() => run(controller.signal));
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
  }, (signal) => provider.complete(messages, {
    ...options,
    timeoutMs,
    signal,
    switchProviderOrKey,
  }));
  const firstSwitch = options.switchProviderOrKey === true;
  try {
    return await run(firstSwitch);
  } catch (error) {
    if (error?.message === "task_cancelled" || error?.message === "step_heartbeat_failed") throw error;
    if (!/timeout|provider_all_unavailable/i.test(String(error?.message || ""))) throw error;
    try {
      return await run(true);
    } catch (retryError) {
      if (retryError?.message === "task_cancelled") throw retryError;
      throw new Error("模型在当前步骤等待 60 秒仍未返回，系统已切换可用模型重试但仍失败：" + String(retryError?.message || "模型无响应"));
    }
  }
}
