import { isValidRef, isValidRepo } from "../contracts/v1/execution-context.mjs";

const deny = (reason) => Object.freeze({ allowed: false, decision: "DENY", reason });

export function evaluatePolicy({ principal, capability, resource, approval, risk = "R0" } = {}) {
  if (!principal?.tenantId || !principal?.userId || !principal?.actorId) return deny("authenticated_principal_required");
  if (typeof capability !== "string" || !capability) return deny("capability_required");
  if (!resource?.tenantId || !resource?.projectId || !resource?.resourceId) return deny("resource_scope_required");
  if (resource.tenantId !== principal.tenantId) return deny("tenant_scope_mismatch");
  if (!Array.isArray(principal.capabilitySet) || !principal.capabilitySet.includes(capability)) return deny("capability_not_granted");
  if (!principal.resourceScope || Object.entries(resource).some(([key, value]) => principal.resourceScope[key] !== value)) {
    return deny("resource_scope_mismatch");
  }
  if (risk === "R2" || risk === "R3") {
    const valid =
      approval &&
      approval.userId === principal.userId &&
      approval.actorId === principal.actorId &&
      approval.action === capability &&
      approval.resourceId === resource.resourceId &&
      typeof approval.parameterFingerprint === "string" &&
      typeof approval.nonce === "string" &&
      Number.isFinite(Date.parse(approval.expiresAt)) &&
      Date.parse(approval.expiresAt) > Date.now() &&
      approval.consumed !== true;
    if (!valid) return deny("valid_bound_approval_required");
  }
  return Object.freeze({ allowed: true, decision: "ALLOW", reason: "policy_checks_passed" });
}

/**
 * Verify execution context & policy binding prior to any external side effect.
 * Checks: user present, valid repo, valid ref, policy ALLOW, and scope
 * principal/repo/ref/task strictly match context.
 */
export function assertPolicyBinding({ context, policyDecision, scope, requireRepo = true, requireRef = false } = {}) {
  if (!context || typeof context !== "object") return { ok: false, reason: "execution_context_required" };
  const user = context.user || context.identity?.userId || "";
  const repo = context.repo || context.task?.projectId || "";
  const ref = context.ref || context.task?.ref || "";
  const taskId = context.task_id || context.task?.taskId || "";

  if (typeof user !== "string" || !user.trim()) return { ok: false, reason: "user_required" };
  if (requireRepo && !isValidRepo(repo)) return { ok: false, reason: "invalid_repo" };
  if ((requireRef || ref) && !isValidRef(ref)) return { ok: false, reason: "invalid_ref" };
  if (!taskId) return { ok: false, reason: "task_id_required" };

  if (!policyDecision || policyDecision.allowed !== true || policyDecision.decision !== "ALLOW") {
    return { ok: false, reason: policyDecision?.reason || "policy_denied" };
  }
  if (!scope || typeof scope !== "object") return { ok: false, reason: "policy_scope_required" };

  const scopePrincipal = scope.principal ?? scope.userId ?? scope.tenantId ?? "";
  const scopeRepo = scope.repo ?? scope.projectId ?? "";
  const scopeRef = scope.ref;
  const scopeTask = scope.task ?? scope.taskId ?? scope.resourceId ?? "";

  if (scopePrincipal !== user) return { ok: false, reason: "policy_principal_mismatch" };
  if (scopeRepo !== repo) return { ok: false, reason: "policy_repo_mismatch" };
  if (scopeRef !== undefined && scopeRef !== ref) return { ok: false, reason: "policy_ref_mismatch" };
  if (scopeTask !== taskId) return { ok: false, reason: "policy_task_mismatch" };

  return { ok: true };
}
