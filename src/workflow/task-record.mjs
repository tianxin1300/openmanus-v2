import { assertTransition } from "./state-machine.mjs";

const ALARM_SKIP_STATUSES = new Set([
  "CHAT",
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
    if (request.method === "GET" && url.pathname.endsWith("/index/list")) {
      return Response.json({ tasks: (await this.state.storage.get("index")) ?? [] });
    }
    if (request.method === "GET" && url.pathname.endsWith("/settings/read")) {
      return Response.json((await this.state.storage.get("settings")) ?? null);
    }
    if (request.method === "GET") return Response.json((await this.state.storage.get("task")) ?? null);
    if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
    if (url.pathname.endsWith("/settings/write")) {
      const next = await request.json();
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        return Response.json({ error: "invalid_settings" }, { status: 400 });
      }
      await this.state.storage.put("settings", next);
      return Response.json(next);
    }
    if (url.pathname.endsWith("/index/upsert")) {
      const entry = await request.json();
      if (!entry || typeof entry.taskId !== "string" || !entry.taskId) {
        return Response.json({ error: "invalid_index_entry" }, { status: 400 });
      }
      const existing = (await this.state.storage.get("index")) ?? [];
      const merged = [entry, ...existing.filter((item) => item && item.taskId !== entry.taskId)]
        .sort((a, b) => {
          const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
          if (pinDiff !== 0) return pinDiff;
          return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
        })
        .slice(0, 200);
      await this.state.storage.put("index", merged);
      return Response.json({ ok: true, count: merged.length });
    }
    if (url.pathname.endsWith("/index/remove")) {
      const body = await request.json();
      const existing = (await this.state.storage.get("index")) ?? [];
      const next = existing.filter((item) => item && item.taskId !== body?.taskId);
      await this.state.storage.put("index", next);
      return Response.json({ ok: true, count: next.length });
    }
    if (url.pathname.endsWith("/create")) {
      const task = await request.json();
      if (await this.state.storage.get("task")) return Response.json({ error: "task_already_exists" }, { status: 409 });
      await this.state.storage.put("task", task);
      return Response.json(task, { status: 201 });
    }
    if (url.pathname.endsWith("/upsert")) {
      const task = await request.json();
      await this.state.storage.put("task", task);
      return Response.json(task, { status: 200 });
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
      const next = {
        ...current,
        ...update.patch,
        status: update.status ?? current.status,
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
      };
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
    await executeCodeTask(
      this.env,
      task,
      getProvider(this.env, {
        preferredProvider: task.preferredProvider || undefined,
        preferredModel: task.preferredModel || undefined,
        providerOrder: Array.isArray(task.providerOrder) ? task.providerOrder : undefined,
        rotateKeysOn429: typeof task.rotateKeysOn429 === "boolean" ? task.rotateKeysOn429 : true,
      })
    );
  }
}
