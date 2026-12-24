import { isTerminalEvent } from "../contracts/v1/event-schema.mjs";
import { applyEventToLedger, createEmptyLedger } from "./evidence-ledger.mjs";

const DEFAULT_MAX_EVENTS = 200;

export class AuditRecord {
  constructor(state) {
    this.state = state;
  }

  async _maxEvents() {
    const cfg = await this.state.storage.get("max_events");
    return Number.isInteger(cfg) && cfg >= 2 ? cfg : DEFAULT_MAX_EVENTS;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname.endsWith("/corr/register")) {
      const body = await request.json();
      const taskId = typeof body?.taskId === "string" ? body.taskId.trim() : "";
      if (!taskId) return Response.json({ error: "task_id_required" }, { status: 400 });
      const ids = (await this.state.storage.get("corr_task_ids")) || [];
      if (!ids.includes(taskId)) {
        await this.state.storage.put("corr_task_ids", [...ids, taskId]);
      }
      return Response.json({ ok: true, count: ids.includes(taskId) ? ids.length : ids.length + 1 });
    }

    if (request.method === "GET" && url.pathname.endsWith("/corr/list")) {
      const taskIds = (await this.state.storage.get("corr_task_ids")) || [];
      return Response.json({ taskIds });
    }

    if (request.method === "GET" && url.pathname.endsWith("/evidence")) {
      const ledger = (await this.state.storage.get("ledger")) || null;
      return Response.json({ ledger });
    }

    if (request.method === "POST" && url.pathname.endsWith("/ledger/mark-partial")) {
      const body = await request.json();
      const current = (await this.state.storage.get("ledger")) || createEmptyLedger(body || {});
      current.audit_state = "partial";
      current.recovery = body?.recovery || { state: "partial", failedAt: new Date().toISOString() };
      current.updated_at = new Date().toISOString();
      await this.state.storage.put("ledger", current);
      return Response.json({ ok: true, ledger: current });
    }

    if (request.method === "POST" && url.pathname.endsWith("/config/max-events")) {
      const body = await request.json();
      const maxEvents = Number(body?.maxEvents);
      if (!Number.isInteger(maxEvents) || maxEvents < 2 || maxEvents > 5000) {
        return Response.json({ error: "invalid_max_events" }, { status: 400 });
      }
      await this.state.storage.put("max_events", maxEvents);
      return Response.json({ ok: true, maxEvents });
    }

    if (request.method === "GET") {
      const corrFilter = url.searchParams.get("correlationId") || "";
      const ids = (await this.state.storage.get("event_ids")) || [];
      const events = [];
      for (const id of ids) {
        const ev = await this.state.storage.get("event:" + id);
        if (!ev) continue;
        if (corrFilter && ev.correlationId !== corrFilter && ev.correlation_id !== corrFilter) continue;
        events.push(ev);
      }
      return Response.json({ events });
    }

    if (request.method !== "POST") {
      return Response.json({ error: "method_not_allowed" }, { status: 405 });
    }

    const event = await request.json();
    const id = event.eventId || event.event_id;
    if (!id) return Response.json({ error: "event_id_required" }, { status: 400 });
    const key = "event:" + id;
    if (await this.state.storage.get(key)) {
      return Response.json({ error: "event_id_conflict" }, { status: 409 });
    }

    await this.state.storage.put(key, event);
    const ids = (await this.state.storage.get("event_ids")) || [];
    const terminalIds = new Set((await this.state.storage.get("terminal_event_ids")) || []);
    if (isTerminalEvent(event)) terminalIds.add(id);

    const nextIds = [...ids, id];
    const maxEvents = await this._maxEvents();
    const keptIds = [];
    let excess = Math.max(0, nextIds.length - maxEvents);

    for (const candidate of nextIds) {
      if (excess > 0 && !terminalIds.has(candidate)) {
        await this.state.storage.delete("event:" + candidate);
        excess -= 1;
        continue;
      }
      keptIds.push(candidate);
    }

    await this.state.storage.put("event_ids", keptIds);
    await this.state.storage.put("terminal_event_ids", [...terminalIds]);

    const currentLedger = (await this.state.storage.get("ledger")) || null;
    const nextLedger = applyEventToLedger(currentLedger, event);
    await this.state.storage.put("ledger", nextLedger);

    return Response.json({ ok: true, eventId: id, retained: keptIds.length }, { status: 201 });
  }
}
