export class AuditRecord {
  constructor(state) { this.state = state; }

  async fetch(request) {
    if (request.method === "GET") {
      const ids = (await this.state.storage.get("event_ids")) || [];
      const events = [];
      for (const id of ids.slice(-200)) {
        const ev = await this.state.storage.get("event:" + id);
        if (ev) events.push(ev);
      }
      return Response.json({ events });
    }
    if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
    const event = await request.json(), key = "event:" + event.eventId;
    if (await this.state.storage.get(key)) return Response.json({ error: "event_id_conflict" }, { status: 409 });
    await this.state.storage.put(key, event);
    const ids = (await this.state.storage.get("event_ids")) || [];
    await this.state.storage.put("event_ids", [...ids, event.eventId]);
    return Response.json({ ok: true }, { status: 201 });
  }
}
