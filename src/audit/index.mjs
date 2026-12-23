import { createAuditWriter } from "./event-writer.mjs";

export function auditFor(env, task) {
  const key = task.userId + "\u0000" + task.repo + "\u0000" + task.taskId;
  const stub = env.AUDIT.get(env.AUDIT.idFromName(key));
  const writer = createAuditWriter({
    append: async (event) => {
      const response = await stub.fetch("https://audit.internal/append", {
        method: "POST",
        body: JSON.stringify(event),
      });
      if (!response.ok) throw new Error("audit_storage_http_" + response.status);
      return response.json();
    },
  });
  return {
    ...writer,
    read: async () => {
      const response = await stub.fetch("https://audit.internal/events");
      if (!response.ok) return [];
      const data = await response.json().catch(() => ({}));
      return Array.isArray(data?.events) ? data.events : [];
    },
  };
}
