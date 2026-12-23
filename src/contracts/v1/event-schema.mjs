export const EVENT_SCHEMA_VERSION = "v1";
export const EVENT_FIELDS = Object.freeze(["eventId","type","occurredAt","tenantId","taskId","correlationId","schemaVersion","payload"]);
export function validateEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return { ok:false, reason:"event_required" };
  for (const field of EVENT_FIELDS) if (event[field] === undefined || event[field] === null || event[field] === "") return { ok:false, reason:field + "_required" };
  if (event.schemaVersion !== EVENT_SCHEMA_VERSION) return { ok:false, reason:"unsupported_event_schema_version" };
  if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return { ok:false, reason:"payload_must_be_object" };
  return { ok:true };
}
