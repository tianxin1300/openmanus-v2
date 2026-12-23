import { assertTransition } from "./state-machine.mjs";

const ALARM_SKIP_STATUSES = new Set([
  "AWAITING_APPROVAL",
  "CANCELLED",
  "FAILED",
  "DELIVERED",
  "BLOCKED",
  "TIMED_OUT",
  "PARTIALLY_DELIVERED",
]);

export class TaskRecord {
  constructor(state, env) { this.state = state; this.env = env; }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET") return Response.json(await this.state.storage.get("task") ?? null);
    if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
    if (url.pathname.endsWith("/create")) {
      const task = await request.json();
      if (await this.state.storage.get("task")) return Response.json({ error: "task_already_exists" }, { status: 409 });
      await this.state.storage.put("task", task);
      return Response.json(task, { status: 201 });
    }
    if (url.pathname.endsWith("/start")) {
      await this.state.storage.setAlarm(Date.now() + 1);
      return Response.json({ scheduled: true }, { status: 202 });
    }
    if (url.pathname.endsWith("/update")) {
      const update = await request.json(), current = await this.state.storage.get("task");
      if (!current || current.taskId !== update.taskId) return Response.json({ error: "task_not_found" }, { status: 404 });
      if (current.version !== update.expectedVersion) return Response.json({ error: "version_conflict" }, { status: 409 });
      if (current.status === "CANCELLED" && update.status !== "CANCELLED") return Response.json({ error: "task_cancelled" }, { status: 409 });
      if (update.status && update.status !== current.status) assertTransition(current.status, update.status);
      const next = { ...current, ...update.patch, status: update.status ?? current.status, version: current.version + 1, updatedAt: new Date().toISOString() };
      await this.state.storage.put("task", next);
      return Response.json(next);
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  }

  async alarm() {
    const task = await this.state.storage.get("task");
    if (!task || ALARM_SKIP_STATUSES.has(task.status)) return;
    const { executeCodeTask } = await import("../orchestrator/runner.mjs");
    const { getProvider } = await import("../providers/index.mjs");
    await executeCodeTask(this.env, task, getProvider(this.env));
  }
}
