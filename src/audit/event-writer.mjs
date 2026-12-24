import { validateEvent } from "../contracts/v1/event-schema.mjs";

const secretKey = /(secret|password|token|api[_-]?key|cookie|authorization|private[_-]?key)/i;

function hasSecret(value) {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) => secretKey.test(key) || hasSecret(child));
}

export function createAuditWriter(storage) {
  if (typeof storage?.append !== "function") throw new TypeError("append_only_storage_required");
  return Object.freeze({
    async write(event) {
      const checked = validateEvent(event);
      if (!checked.ok) throw new TypeError(checked.reason);
      if (hasSecret(event)) throw new TypeError("secret_field_forbidden");
      const result = await storage.append(structuredClone(event));
      if (!result?.ok) throw new Error("audit_append_failed");
      return result;
    },
  });
}
