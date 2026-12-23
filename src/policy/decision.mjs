const deny = (reason) => Object.freeze({ allowed:false, decision:"DENY", reason });
export function evaluatePolicy({ principal, capability, resource, approval, risk="R0" } = {}) {
  if (!principal?.tenantId || !principal?.userId || !principal?.actorId) return deny("authenticated_principal_required");
  if (typeof capability !== "string" || !capability) return deny("capability_required");
  if (!resource?.tenantId || !resource?.projectId || !resource?.resourceId) return deny("resource_scope_required");
  if (resource.tenantId !== principal.tenantId) return deny("tenant_scope_mismatch");
  if (!Array.isArray(principal.capabilitySet) || !principal.capabilitySet.includes(capability)) return deny("capability_not_granted");
  if (!principal.resourceScope || Object.entries(resource).some(([key,value]) => principal.resourceScope[key] !== value)) return deny("resource_scope_mismatch");
  if (risk === "R2" || risk === "R3") {
    const valid = approval && approval.userId === principal.userId && approval.actorId === principal.actorId && approval.action === capability && approval.resourceId === resource.resourceId && typeof approval.parameterFingerprint === "string" && typeof approval.nonce === "string" && Number.isFinite(Date.parse(approval.expiresAt)) && Date.parse(approval.expiresAt) > Date.now() && approval.consumed !== true;
    if (!valid) return deny("valid_bound_approval_required");
  }
  return Object.freeze({ allowed:true, decision:"ALLOW", reason:"policy_checks_passed" });
}
