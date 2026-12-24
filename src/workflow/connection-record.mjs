export class ConnectionRecord {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path.endsWith("/connection/read")) {
      return Response.json((await this.state.storage.get("connection")) || null);
    }

    if (request.method === "POST" && path.endsWith("/connection/write")) {
      const record = await request.json();
      if (!record || record.version !== 1 || typeof record.userId !== "string" ||
          !record.userId || !/^\\d+$/.test(String(record.installationId || "")) ||
          !/^\\d+$/.test(String(record.accountId || "")) ||
          !Array.isArray(record.authorizedRepositoryIds) ||
          !Array.isArray(record.selectedRepositoryIds)) {
        return Response.json({ error: "invalid_connection_record" }, { status: 400 });
      }
      await this.state.storage.put("connection", record);
      return Response.json({ ok: true });
    }

    if (request.method === "DELETE" && path.endsWith("/connection/delete")) {
      await this.state.storage.delete("connection");
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && path.endsWith("/state/put")) {
      const pending = await request.json();
      const requiresPkce = pending?.phase === "oauth";
      if (!pending || typeof pending.userId !== "string" || !pending.userId ||
          typeof pending.callbackUrl !== "string" ||
          (requiresPkce && (typeof pending.codeVerifier !== "string" || pending.codeVerifier.length < 43 || pending.codeVerifier.length > 128)) ||
          !["installation", "oauth"].includes(pending.phase) || !Number.isFinite(pending.expiresAt)) {
        return Response.json({ error: "invalid_oauth_state" }, { status: 400 });
      }
      await this.state.storage.put("pending", pending);
      await this.state.storage.setAlarm(pending.expiresAt);
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && path.endsWith("/state/consume")) {
      const pending = await this.state.storage.transaction(async (txn) => {
        const value = await txn.get("pending");
        if (!value) return null;
        await txn.delete("pending");
        return value;
      });
      await this.state.storage.deleteAlarm();
      if (!pending || pending.expiresAt <= Date.now()) return Response.json(null);
      return Response.json(pending);
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  }

  async alarm() {
    await this.state.storage.delete("pending");
  }
}
