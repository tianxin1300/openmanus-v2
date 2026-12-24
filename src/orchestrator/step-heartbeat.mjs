const STOP_STATES = new Set(["CANCELLED", "FAILED", "BLOCKED", "TIMED_OUT", "DELIVERED", "PARTIALLY_DELIVERED"]);

export async function withStepHeartbeat({ task, step, save, read, intervalMs = 15000 }, run) {
  const controller = new AbortController();
  let active = true;
  let timer = null;
  let heartbeat = Promise.resolve();
  const beat = () => {
    if (!active) return;
    heartbeat = heartbeat.then(async () => {
      if (!active) return;
      const current = await read();
      if (!current || STOP_STATES.has(current.status)) {
        controller.abort();
        return;
      }
      Object.assign(task, current);
      const updated = await save({
        heartbeatAt: new Date().toISOString(),
        heartbeatStep: step,
        heartbeatDetail: "等待模型返回当前步骤结果",
      });
      if (updated) Object.assign(task, updated);
    }).catch(() => {});
    timer = setTimeout(beat, intervalMs);
  };
  timer = setTimeout(beat, intervalMs);
  try {
    return await run(controller.signal);
  } finally {
    active = false;
    if (timer) clearTimeout(timer);
    await heartbeat;
  }
}
