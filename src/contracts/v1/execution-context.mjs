const fields = {
  identity: ["tenantId", "userId", "actorId", "actorType", "authnMethod"],
  task: ["projectId", "taskId", "correlationId"],
  authorization: ["policyDecisionId", "capabilitySet", "resourceScope"],
  control: ["deadline", "budget", "idempotencyKey"],
  evidence: ["traceId", "eventId", "schemaVersion", "evidenceRefs"],
};

export const EXECUTION_CONTEXT_SCHEMA_VERSION = 1;
export const IMMUTABLE_CONTEXT_FIELDS = Object.freeze([
  "user",
  "repo",
  "ref",
  "task_id",
  "parent_task_id",
  "correlation_id",
]);
export const IMMUTABLE_TASK_FIELDS = Object.freeze([
  "userId",
  "repo",
  "ref",
  "taskId",
  "parentTaskId",
  "correlationId",
]);

const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const REPO_PART_RE = /^[A-Za-z0-9_.-]+$/;
const INVALID_REF_RE = /[\s\\~^:?*[\x00-\x1f\x7f]/;

export function isValidRepo(repo) {
  if (typeof repo !== "string" || !repo) return false;
  const parts = repo.split("/");
  return parts.length === 2 && parts.every((p) => REPO_PART_RE.test(p) && p !== "." && p !== "..");
}

export function isValidRef(ref) {
  if (typeof ref !== "string") return false;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed !== ref) return false;
  if (trimmed.includes("..") || trimmed.includes("@{") || trimmed.includes("//")) return false;
  if (trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.endsWith(".") || trimmed.endsWith(".lock")) return false;
  return !INVALID_REF_RE.test(trimmed);
}

export function deriveCorrelationId({ taskId, parentContext, parentTask } = {}) {
  const parentCorr =
    (typeof parentContext?.correlation_id === "string" && parentContext.correlation_id) ||
    (typeof parentContext?.task?.correlationId === "string" && parentContext.task.correlationId) ||
    (typeof parentTask?.correlationId === "string" && parentTask.correlationId) ||
    (typeof parentTask?.executionContext?.correlation_id === "string" && parentTask.executionContext.correlation_id) ||
    "";
  if (parentCorr) return parentCorr;
  if (typeof taskId !== "string" || !taskId.trim()) throw new TypeError("task_id_required");
  return "corr-" + taskId.trim();
}

export function createExecutionEnvelope({
  principal,
  user,
  repo,
  ref = "main",
  taskId,
  parentTaskId = null,
  parentContext = null,
  parentTask = null,
  operation = "task.create",
  session = null,
  policy = null,
  requestId = null,
  createdAt = null,
  authorization,
  control,
  evidence,
} = {}) {
  const resolvedUser =
    (typeof user === "string" && user.trim()) ||
    (typeof principal?.userId === "string" && principal.userId.trim()) ||
    "";
  if (!resolvedUser) throw new TypeError("user_required");
  if (typeof taskId !== "string" || !taskId.trim()) throw new TypeError("task_id_required");
  if (typeof repo !== "string" || !repo.trim()) throw new TypeError("repo_required");
  if (repo !== "chat" && !isValidRepo(repo)) throw new TypeError("invalid_repo");
  const resolvedRef = typeof ref === "string" && ref ? ref : "main";
  if (!isValidRef(resolvedRef)) throw new TypeError("invalid_ref");

  const resolvedParentTaskId =
    parentTaskId !== null && parentTaskId !== undefined && parentTaskId !== ""
      ? String(parentTaskId)
      : parentTask?.taskId
        ? String(parentTask.taskId)
        : parentContext?.task_id
          ? String(parentContext.task_id)
          : null;

  const correlationId = deriveCorrelationId({ taskId, parentContext, parentTask });
  const now = typeof createdAt === "string" && createdAt ? createdAt : new Date().toISOString();
  const resolvedRequestId = typeof requestId === "string" && requestId ? requestId : crypto.randomUUID();
  const resolvedSession = session && typeof session === "object"
    ? {
        id: session.id || resolvedRequestId,
        authnMethod: session.authnMethod || principal?.authnMethod || "access",
        actorType: session.actorType || principal?.actorType || "user",
      }
    : {
        id: resolvedRequestId,
        authnMethod: principal?.authnMethod || "access",
        actorType: principal?.actorType || "user",
      };
  const resolvedPolicy = policy && typeof policy === "object"
    ? {
        allowed: Boolean(policy.allowed),
        decision: policy.decision || (policy.allowed ? "ALLOW" : "DENY"),
        reason: policy.reason || "",
        policyDecisionId: policy.policyDecisionId || authorization?.policyDecisionId || crypto.randomUUID(),
      }
    : {
        allowed: true,
        decision: "ALLOW",
        reason: "policy_checks_passed",
        policyDecisionId: authorization?.policyDecisionId || crypto.randomUUID(),
      };

  const base = {
    schema_version: EXECUTION_CONTEXT_SCHEMA_VERSION,
    version: "v1",
    user: resolvedUser,
    repo,
    ref: resolvedRef,
    task_id: taskId,
    parent_task_id: resolvedParentTaskId,
    correlation_id: correlationId,
    operation: typeof operation === "string" && operation.trim() ? operation.trim() : "task.create",
    session: resolvedSession,
    policy: resolvedPolicy,
    request_id: resolvedRequestId,
    created_at: now,
  };

  if (principal && authorization && control && evidence) {
    return {
      ...base,
      identity: Object.fromEntries(fields.identity.map((key) => [key, principal[key]])),
      task: {
        projectId: repo,
        taskId,
        correlationId,
        parentTaskId: resolvedParentTaskId,
        ref: resolvedRef,
      },
      authorization: {
        policyDecisionId: resolvedPolicy.policyDecisionId,
        capabilitySet: [...(authorization.capabilitySet ?? [])],
        resourceScope: structuredClone(authorization.resourceScope),
        approvalRef: authorization.approvalRef ?? null,
      },
      control: {
        deadline: control.deadline,
        budget: structuredClone(control.budget),
        cancelSignal: control.cancelSignal ?? null,
        idempotencyKey: control.idempotencyKey,
      },
      evidence: {
        traceId: evidence.traceId,
        eventId: evidence.eventId,
        schemaVersion: "v1",
        evidenceRefs: [...(evidence.evidenceRefs ?? [])],
      },
    };
  }
  return base;
}

export function bindExecutionContext({ principal, task, authorization, control, evidence }) {
  if (![principal, task, authorization, control, evidence].every(record)) {
    throw new TypeError("trusted_server_context_required");
  }
  const correlationId = task.correlationId || deriveCorrelationId({ taskId: task.taskId, parentTask: task });
  const ref = task.ref || "main";
  const parentTaskId = task.parentTaskId ?? null;
  return {
    schema_version: EXECUTION_CONTEXT_SCHEMA_VERSION,
    version: "v1",
    user: principal.userId,
    repo: task.projectId,
    ref,
    task_id: task.taskId,
    parent_task_id: parentTaskId,
    correlation_id: correlationId,
    operation: task.operation || "task.create",
    session: {
      id: evidence.traceId,
      authnMethod: principal.authnMethod,
      actorType: principal.actorType,
    },
    policy: {
      allowed: true,
      decision: "ALLOW",
      reason: "policy_checks_passed",
      policyDecisionId: authorization.policyDecisionId,
    },
    request_id: control.idempotencyKey,
    created_at: new Date().toISOString(),
    identity: Object.fromEntries(fields.identity.map((key) => [key, principal[key]])),
    task: Object.fromEntries(fields.task.map((key) => [key, key === "correlationId" ? correlationId : task[key]])),
    authorization: {
      policyDecisionId: authorization.policyDecisionId,
      capabilitySet: [...(authorization.capabilitySet ?? [])],
      resourceScope: structuredClone(authorization.resourceScope),
      approvalRef: authorization.approvalRef ?? null,
    },
    control: {
      deadline: control.deadline,
      budget: structuredClone(control.budget),
      cancelSignal: control.cancelSignal ?? null,
      idempotencyKey: control.idempotencyKey,
    },
    evidence: {
      traceId: evidence.traceId,
      eventId: evidence.eventId,
      schemaVersion: "v1",
      evidenceRefs: [...(evidence.evidenceRefs ?? [])],
    },
  };
}

export function validateExecutionContext(ctx) {
  if (!record(ctx) || ctx.version !== "v1") return { ok: false, reason: "unsupported_context_version" };
  for (const [group, names] of Object.entries(fields)) {
    if (!record(ctx[group])) return { ok: false, reason: group + "_required" };
    for (const name of names) {
      if (ctx[group][name] === undefined || ctx[group][name] === null || ctx[group][name] === "") {
        return { ok: false, reason: group + "." + name + "_required" };
      }
    }
  }
  if (!Array.isArray(ctx.authorization.capabilitySet) || !record(ctx.authorization.resourceScope) || !Array.isArray(ctx.evidence.evidenceRefs)) {
    return { ok: false, reason: "invalid_context_shape" };
  }
  return { ok: true };
}

export function assertImmutableEnvelopeFields(current, next) {
  if (!record(current) || !record(next)) return { ok: true };
  for (const field of IMMUTABLE_CONTEXT_FIELDS) {
    if (current[field] === undefined) continue;
    const nextVal = next[field];
    if (nextVal !== current[field]) {
      return { ok: false, field, reason: "immutable_context_field:" + field };
    }
  }
  return { ok: true };
}

export function assertImmutableTaskPatch(currentTask, patch) {
  if (!record(currentTask) || !record(patch)) return { ok: true };
  for (const field of IMMUTABLE_TASK_FIELDS) {
    if (!Object.hasOwn(patch, field)) continue;
    if (patch[field] !== currentTask[field]) {
      return { ok: false, field, reason: "immutable_context_field:" + field };
    }
  }
  if (Object.hasOwn(patch, "executionContext") && record(currentTask.executionContext)) {
    if (!record(patch.executionContext)) {
      return { ok: false, field: "executionContext", reason: "immutable_context_field:executionContext" };
    }
    const envCheck = assertImmutableEnvelopeFields(currentTask.executionContext, patch.executionContext);
    if (!envCheck.ok) return envCheck;
  }
  return { ok: true };
}

export function updateExecutionOperation(envelope, nextOperation) {
  if (!record(envelope)) throw new TypeError("execution_context_required");
  if (typeof nextOperation !== "string" || !nextOperation.trim()) throw new TypeError("operation_required");
  return {
    ...structuredClone(envelope),
    operation: nextOperation.trim(),
    updated_at: new Date().toISOString(),
  };
}
