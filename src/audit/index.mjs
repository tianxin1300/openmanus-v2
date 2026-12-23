import { createAuditWriter } from "./event-writer.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";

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
    writeBound: async (type, payload = {}) => {
      const envelope = buildEventEnvelope(task, type, payload);
      return writer.write(envelope);
    },
    read: async (correlationId = "") => {
      const qs = correlationId ? "?correlationId=" + encodeURIComponent(correlationId) : "";
      const response = await stub.fetch("https://audit.internal/events" + qs);
      if (!response.ok) return [];
      const data = await response.json().catch(() => ({}));
      return Array.isArray(data?.events) ? data.events : [];
    },
    readLedger: async () => {
      const response = await stub.fetch("https://audit.internal/evidence");
      if (!response.ok) return null;
      const data = await response.json().catch(() => ({}));
      return data?.ledger || null;
    },
    markPartial: async (recovery) => {
      try {
        await stub.fetch("https://audit.internal/ledger/mark-partial", {
          method: "POST",
          body: JSON.stringify({ taskId: task.taskId, correlationId: task.correlationId, userId: task.userId, repo: task.repo, recovery }),
        });
      } catch {
        /* Best-effort ledger marker when AUDIT DO itself is down; TaskRecord holds durable recovery record. */
      }
    },
  };
}

function corrIndexStub(env, userId, repo, correlationId) {
  const key = userId + "\u0000" + repo + "\u0000__corr__:" + correlationId;
  return env.AUDIT.get(env.AUDIT.idFromName(key));
}

export async function registerCorrelationTask(env, task) {
  try {
    if (!env?.AUDIT || !task?.userId || !task?.repo || !task?.correlationId || !task?.taskId) return;
    await corrIndexStub(env, task.userId, task.repo, task.correlationId).fetch("https://audit.internal/corr/register", {
      method: "POST",
      body: JSON.stringify({ taskId: task.taskId }),
    });
  } catch {
    /* Correlation index must not break minimal test stubs. */
  }
}

export async function listCorrelationTaskIds(env, userId, repo, correlationId) {
  if (!env?.AUDIT || !userId || !repo || !correlationId) return [];
  const res = await corrIndexStub(env, userId, repo, correlationId).fetch("https://audit.internal/corr/list");
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data?.taskIds) ? data.taskIds : [];
}
