const SCHEDULE_KEY = "alarmSchedule";

export async function scheduleTaskAlarm(storage, lane, whenMs) {
  if (!storage?.setAlarm || !lane || !Number.isFinite(whenMs)) throw new Error("task_alarm_schedule_invalid");
  const schedule = await storage.get(SCHEDULE_KEY) || {};
  schedule[lane] = Math.max(Date.now() + 1, Math.trunc(whenMs));
  await storage.put(SCHEDULE_KEY, schedule);
  const next = Math.min(...Object.values(schedule).filter(Number.isFinite));
  if (Number.isFinite(next)) await storage.setAlarm(next);
  return next;
}

export async function clearTaskAlarm(storage, lane) {
  const schedule = await storage.get(SCHEDULE_KEY) || {};
  delete schedule[lane];
  if (Object.keys(schedule).length) {
    await storage.put(SCHEDULE_KEY, schedule);
    const next = Math.min(...Object.values(schedule).filter(Number.isFinite));
    if (Number.isFinite(next)) await storage.setAlarm(Math.max(Date.now() + 1, next));
    return next;
  }
  await storage.delete(SCHEDULE_KEY);
  await storage.deleteAlarm?.();
  return null;
}

export async function clearAllTaskAlarms(storage) {
  await storage.delete(SCHEDULE_KEY);
  await storage.deleteAlarm?.();
}

export async function takeDueTaskAlarm(storage, nowMs = Date.now()) {
  const schedule = await storage.get(SCHEDULE_KEY) || {};
  const due = Object.entries(schedule).filter(([, at]) => Number.isFinite(at) && at <= nowMs)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  if (!due.length) {
    const next = Math.min(...Object.values(schedule).filter(Number.isFinite));
    if (Number.isFinite(next)) await storage.setAlarm(Math.max(nowMs + 1, next));
    else await storage.deleteAlarm?.();
    return null;
  }
  const [lane, at] = due[0];
  delete schedule[lane];
  if (Object.keys(schedule).length) {
    await storage.put(SCHEDULE_KEY, schedule);
    const next = Math.min(...Object.values(schedule).filter(Number.isFinite));
    if (Number.isFinite(next)) await storage.setAlarm(Math.max(nowMs + 1, next));
  } else {
    await storage.delete(SCHEDULE_KEY);
    await storage.deleteAlarm?.();
  }
  return { lane, at };
}
