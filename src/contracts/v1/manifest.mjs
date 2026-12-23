export function validateManifest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok:false, reason:"manifest_required" };
  if (typeof value.id !== "string" || !value.id.trim()) return { ok:false, reason:"manifest_id_required" };
  if (!Array.isArray(value.capabilities) || value.capabilities.some((x) => typeof x !== "string" || !x.trim())) return { ok:false, reason:"manifest_capabilities_invalid" };
  return { ok:true };
}
