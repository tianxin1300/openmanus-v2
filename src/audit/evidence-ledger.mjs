export function createEmptyLedger(seed = {}) {
  return {
    schema_version: 1,
    task_id: seed.task_id || seed.taskId || "",
    parent_task_id: seed.parent_task_id ?? seed.parentTaskId ?? null,
    correlation_id: seed.correlation_id || seed.correlationId || "",
    user: seed.user || seed.userId || "",
    repo: seed.repo || "",
    ref: seed.ref || "main",
    branch: seed.branch || null,
    commits: Array.isArray(seed.commits) ? [...seed.commits] : (seed.headSha ? [seed.headSha] : []),
    head_sha: seed.headSha || null,
    verification_run: seed.verification_run || null,
    pr: seed.pr || null,
    merge_sha: seed.mergeSha || null,
    deploy_version: seed.deployedVersionId
      ? { version_id: seed.deployedVersionId, deployed_at: seed.deployedAt || null, commit_sha: seed.deployCommitSha || null }
      : null,
    needs_deploy: Boolean(seed.needsDeploy),
    audit_state: seed.auditState || "complete",
    recovery: seed.auditRecovery || null,
    updated_at: new Date().toISOString(),
  };
}

export function applyEventToLedger(current, event) {
  const base = current && typeof current === "object"
    ? structuredClone(current)
    : createEmptyLedger(event);
  base.task_id = event.task_id || event.taskId || base.task_id;
  base.parent_task_id = event.parent_task_id ?? base.parent_task_id ?? null;
  base.correlation_id = event.correlation_id || event.correlationId || base.correlation_id;
  base.user = event.tenantId || base.user;
  const p = event.payload || {};

  if (typeof p.repo === "string" && p.repo) base.repo = p.repo;
  if (typeof p.ref === "string" && p.ref) base.ref = p.ref;
  if (typeof p.branch === "string" && p.branch) base.branch = p.branch;
  const sha = typeof p.headSha === "string" && p.headSha
    ? p.headSha
    : (typeof p.commitSha === "string" && p.commitSha ? p.commitSha : "");
  if (sha) {
    base.head_sha = sha;
    if (!base.commits.includes(sha)) base.commits.push(sha);
  }
  if (p.runId || p.runUrl) {
    base.verification_run = {
      run_id: p.runId ?? base.verification_run?.run_id ?? null,
      run_url: p.runUrl ?? base.verification_run?.run_url ?? null,
      conclusion: event.type === "task.verification.passed" ? "success" : (p.conclusion ?? base.verification_run?.conclusion ?? null),
    };
  }
  if (p.prNumber || p.url) {
    base.pr = {
      number: p.prNumber ?? base.pr?.number ?? null,
      url: p.url ?? base.pr?.url ?? null,
      merged: event.type === "git.pr.merged" ? true : Boolean(base.pr?.merged),
    };
  }
  if (typeof p.mergeSha === "string" && p.mergeSha) {
    base.merge_sha = p.mergeSha;
    if (base.pr) base.pr.merged = true;
  }
  if (typeof p.snapshot_id === "string" && p.snapshot_id) {
    base.last_snapshot_id = p.snapshot_id;
  }
  if (typeof p.after_sha === "string" && p.after_sha && String(event.type || "").startsWith("workspace.")) {
    base.workspace_head_sha = p.after_sha;
    if (!base.commits.includes(p.after_sha)) base.commits.push(p.after_sha);
  }
  if (Array.isArray(p.changed_paths) && p.changed_paths.length) {
    const prev = Array.isArray(base.workspace_changed_paths) ? base.workspace_changed_paths : [];
    base.workspace_changed_paths = [...new Set([...prev, ...p.changed_paths])];
  }
  if (typeof p.actor_id === "string" && p.actor_id && String(event.type || "").startsWith("workspace.")) {
    base.last_workspace_actor_id = p.actor_id;
  }
  if (typeof p.agent_provider === "string" && p.agent_provider && String(event.type || "").startsWith("workspace.")) {
    base.last_workspace_provider = p.agent_provider;
  }
  if (typeof p.tool_call_id === "string" && p.tool_call_id && String(event.type || "").startsWith("workspace.")) {
    base.last_workspace_tool_call_id = p.tool_call_id;
  }
    if (typeof p.needsDeploy === "boolean") base.needs_deploy = p.needsDeploy;
  if (typeof p.versionId === "string" && p.versionId) {
    base.deploy_version = {
      version_id: p.versionId,
      deployed_at: event.occurred_at || event.occurredAt || new Date().toISOString(),
      commit_sha: p.commitSha || base.merge_sha || base.head_sha || null,
    };
  }
  if (event.type === "task.audit.partial_recovered") {
    base.audit_state = "complete";
    base.recovery = {
      ...(base.recovery || {}),
      state: "recovered",
      recovered_at: event.occurred_at || event.occurredAt || new Date().toISOString(),
    };
  }
  base.updated_at = event.occurred_at || event.occurredAt || new Date().toISOString();
  return base;
}

export function buildLedgerFromTask(task, auditLedger = null) {
  const merged = auditLedger ? structuredClone(auditLedger) : createEmptyLedger(task);
  merged.task_id = task.taskId || merged.task_id;
  merged.parent_task_id = task.parentTaskId ?? merged.parent_task_id ?? null;
  merged.correlation_id = task.correlationId || merged.correlation_id;
  merged.user = task.userId || merged.user;
  merged.repo = task.repo || merged.repo;
  merged.ref = task.ref || task.executionContext?.ref || merged.ref || "main";
  merged.branch = task.branch || merged.branch || null;
  merged.head_sha = task.headSha || merged.head_sha || null;
  if (merged.head_sha && !merged.commits.includes(merged.head_sha)) merged.commits.push(merged.head_sha);
  if (task.ci?.runId || task.ci?.runUrl) {
    merged.verification_run = {
      run_id: task.ci.runId ?? merged.verification_run?.run_id ?? null,
      run_url: task.ci.runUrl ?? merged.verification_run?.run_url ?? null,
      conclusion: task.ci.conclusion ?? merged.verification_run?.conclusion ?? "success",
    };
  }
  if (task.pr?.number || task.pr?.url) {
    merged.pr = {
      number: task.pr.number ?? merged.pr?.number ?? null,
      url: task.pr.url ?? merged.pr?.url ?? null,
      merged: Boolean(task.pr.merged || task.mergeSha || merged.pr?.merged),
    };
  }
  merged.merge_sha = task.mergeSha || merged.merge_sha || null;
  merged.needs_deploy = typeof task.needsDeploy === "boolean" ? task.needsDeploy : merged.needs_deploy;
  if (task.deployedVersionId) {
    merged.deploy_version = {
      version_id: task.deployedVersionId,
      deployed_at: task.deployedAt || merged.deploy_version?.deployed_at || null,
      commit_sha: task.deployCommitSha || merged.merge_sha || null,
    };
  }
  merged.audit_state = task.auditState || (task.status === "PARTIALLY_DELIVERED" ? "partial" : merged.audit_state || "complete");
  merged.recovery = task.auditRecovery || merged.recovery || null;
  return merged;
}

export function evaluateLedgerCompleteness(ledger, task) {
  const missing = [];
  const auditState = task?.auditState || ledger?.audit_state || "complete";
  if (task?.status === "PARTIALLY_DELIVERED" || auditState === "partial" || auditState === "pending") {
    return { ok: false, state: auditState === "pending" ? "pending" : "partial", missing: ["audit_recovery"] };
  }
  if (ledger?.recovery && ["partial", "pending"].includes(ledger.recovery.state)) {
    return { ok: false, state: ledger.recovery.state, missing: ["audit_recovery"] };
  }
  if (task?.status === "DELIVERED" || task?.mergeSha) {
    if (!ledger?.branch) missing.push("branch");
    if (!ledger?.head_sha) missing.push("head_sha");
    if (!ledger?.verification_run?.run_url && !ledger?.verification_run?.run_id) missing.push("verification_run");
    if (!ledger?.pr?.number) missing.push("pr");
    if (!ledger?.merge_sha) missing.push("merge_sha");
    if (ledger?.needs_deploy && !ledger?.deploy_version?.version_id) missing.push("deploy_version");
  }
  return { ok: missing.length === 0, state: missing.length === 0 ? "complete" : "pending", missing };
}
