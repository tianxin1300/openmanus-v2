const fields = {
  identity: ["tenantId", "userId", "actorId", "actorType", "authnMethod"],
  task: ["projectId", "taskId", "correlationId"],
  authorization: ["policyDecisionId", "capabilitySet", "resourceScope"],
  control: ["deadline", "budget", "idempotencyKey"],
  evidence: ["traceId", "eventId", "schemaVersion", "evidenceRefs"],
};
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export function bindExecutionContext({ principal, task, authorization, control, evidence }) {
  if (![principal, task, authorization, control, evidence].every(record)) throw new TypeError("trusted_server_context_required");
  return {
    version: "v1",
    identity: Object.fromEntries(fields.identity.map((key) => [key, principal[key]])),
    task: Object.fromEntries(fields.task.map((key) => [key, task[key]])),
    authorization: { policyDecisionId: authorization.policyDecisionId, capabilitySet: [...(authorization.capabilitySet ?? [])], resourceScope: structuredClone(authorization.resourceScope), approvalRef: authorization.approvalRef ?? null },
    control: { deadline: control.deadline, budget: structuredClone(control.budget), cancelSignal: control.cancelSignal ?? null, idempotencyKey: control.idempotencyKey },
    evidence: { traceId: evidence.traceId, eventId: evidence.eventId, schemaVersion: "v1", evidenceRefs: [...(evidence.evidenceRefs ?? [])] },
  };
}
export function validateExecutionContext(ctx) {
  if (!record(ctx) || ctx.version !== "v1") return { ok: false, reason: "unsupported_context_version" };
  for (const [group, names] of Object.entries(fields)) {
    if (!record(ctx[group])) return { ok: false, reason: group + "_required" };
    for (const name of names) if (ctx[group][name] === undefined || ctx[group][name] === null || ctx[group][name] === "") return { ok: false, reason: group + "." + name + "_required" };
  }
  if (!Array.isArray(ctx.authorization.capabilitySet) || !record(ctx.authorization.resourceScope) || !Array.isArray(ctx.evidence.evidenceRefs)) return { ok: false, reason: "invalid_context_shape" };
  return { ok: true };
}
