export const EVENT_SCHEMA_VERSION = "v1";
export const EVENT_SCHEMA_VERSION_NUM = 1;
export const EVENT_FIELDS = Object.freeze([
  "eventId",
  "type",
  "occurredAt",
  "tenantId",
  "taskId",
  "correlationId",
  "schemaVersion",
  "payload",
]);

export const RESERVED_EVENT_KEYS = new Set([
  "event_id",
  "eventId",
  "schema_version",
  "schemaVersion",
  "task_id",
  "taskId",
  "correlation_id",
  "correlationId",
  "parent_task_id",
  "parentTaskId",
  "type",
  "occurred_at",
  "occurredAt",
  "timestamp",
  "tenantId",
  "user",
]);

export const TERMINAL_EVENT_TYPES = new Set([
  "task.delivered",
  "task.failed",
  "task.cancelled",
  "task.timed_out",
  "task.blocked",
  "task.partially_delivered",
  "task.deployed",
  "task.audit.partial_recovered",
  "git.pr.merged",
]);

export function isTerminalEvent(event) {
  return Boolean(event && typeof event.type === "string" && TERMINAL_EVENT_TYPES.has(event.type));
}

function sanitizePayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(raw)) {
    if (RESERVED_EVENT_KEYS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

/**
 * Server-authoritative event envelope builder.
 * Always generates event_id and occurred_at server-side and overwrites/drops
 * any caller-supplied reserved envelope fields (event_id, task_id,
 * correlation_id, parent_task_id, schema_version, type, timestamp/occurred_at).
 */
export function buildEventEnvelope(source, type, payload = {}) {
  const ctx = source?.executionContext || source || {};
  const taskId = String(source?.taskId || ctx.task_id || ctx.task?.taskId || "");
  const tenantId = String(source?.userId || ctx.user || ctx.identity?.userId || "");
  const correlationId = String(
    source?.correlationId || ctx.correlation_id || ctx.task?.correlationId || (taskId ? "corr-" + taskId : "")
  );
  const parentTaskId =
    source?.parentTaskId ??
    ctx.parent_task_id ??
    ctx.task?.parentTaskId ??
    null;
  if (!taskId) throw new TypeError("task_id_required");
  if (!tenantId) throw new TypeError("tenant_id_required");
  if (!correlationId) throw new TypeError("correlation_id_required");
  if (typeof type !== "string" || !type.trim()) throw new TypeError("event_type_required");

  const eventId = crypto.randomUUID();
  const occurredAt = new Date().toISOString();
  const cleanPayload = sanitizePayload(payload);

  return {
    event_id: eventId,
    eventId,
    schema_version: EVENT_SCHEMA_VERSION_NUM,
    schemaVersion: EVENT_SCHEMA_VERSION,
    task_id: taskId,
    taskId,
    correlation_id: correlationId,
    correlationId,
    parent_task_id: parentTaskId === null || parentTaskId === undefined ? null : String(parentTaskId),
    tenantId,
    type: type.trim(),
    occurred_at: occurredAt,
    occurredAt,
    payload: cleanPayload,
  };
}

export function validateEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return { ok: false, reason: "event_required" };
  for (const field of EVENT_FIELDS) {
    if (event[field] === undefined || event[field] === null || event[field] === "") {
      return { ok: false, reason: field + "_required" };
    }
  }
  if (event.schemaVersion !== EVENT_SCHEMA_VERSION) {
    return { ok: false, reason: "unsupported_event_schema_version" };
  }
  if (event.schema_version !== undefined && event.schema_version !== EVENT_SCHEMA_VERSION_NUM) {
    return { ok: false, reason: "unsupported_event_schema_version" };
  }
  if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) {
    return { ok: false, reason: "payload_must_be_object" };
  }
  return { ok: true };
}
