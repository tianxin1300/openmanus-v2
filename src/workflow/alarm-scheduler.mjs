const SCHEDULE_KEY = "alarmSchedule";
const memorySchedules = new WeakMap();

async function readSchedule(storage) {
  if (typeof storage?.get === "function" && typeof storage?.put === "function") return await storage.get(SCHEDULE_KEY) || {};
  return memorySchedules.get(storage) || {};
}

async function writeSchedule(storage, schedule) {
  if (typeof storage?.get === "function" && typeof storage?.put === "function") await storage.put(SCHEDULE_KEY, schedule);
  else memorySchedules.set(storage, schedule);
}

async function deleteSchedule(storage) {
  if (typeof storage?.get === "function" && typeof storage?.delete === "function") await storage.delete(SCHEDULE_KEY);
  else await writeSchedule(storage, {});
}

export async function scheduleTaskAlarm(storage, lane, whenMs) {
  if (!storage?.setAlarm || !lane || !Number.isFinite(whenMs)) throw new Error("task_alarm_schedule_invalid");
  const schedule = await readSchedule(storage);
  schedule[lane] = Math.max(Date.now() + 1, Math.trunc(whenMs));
  await writeSchedule(storage, schedule);
  const next = Math.min(...Object.values(schedule).filter(Number.isFinite));
  if (Number.isFinite(next)) await storage.setAlarm(next);
  return next;
}

export async function clearTaskAlarm(storage, lane) {
  const schedule = await readSchedule(storage);
  delete schedule[lane];
  if (Object.keys(schedule).length) {
    await writeSchedule(storage, schedule);
    const next = Math.min(...Object.values(schedule).filter(Number.isFinite));
    if (Number.isFinite(next)) await storage.setAlarm(Math.max(Date.now() + 1, next));
    return next;
  }
  await deleteSchedule(storage);
  await storage.deleteAlarm?.();
  return null;
}

export async function clearAllTaskAlarms(storage) {
  await deleteSchedule(storage);
  await storage.deleteAlarm?.();
}

export async function takeDueTaskAlarm(storage, nowMs = Date.now()) {
  const schedule = await readSchedule(storage);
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
    await writeSchedule(storage, schedule);
    const next = Math.min(...Object.values(schedule).filter(Number.isFinite));
    if (Number.isFinite(next)) await storage.setAlarm(Math.max(nowMs + 1, next));
  } else {
    await deleteSchedule(storage);
    await storage.deleteAlarm?.();
  }
  return { lane, at };
}

