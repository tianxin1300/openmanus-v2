import { createTaskRecord, deleteTaskRecord, getTaskRecord, listTaskRecords, removeTaskIndexEntry, summarizeTask, updateTaskRecord, upsertTaskRecord } from "../workflow/task-store.mjs";
import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { bindExecutionContext, createExecutionEnvelope, deriveCorrelationId } from "../contracts/v1/execution-context.mjs";
import { auditFor } from "../audit/index.mjs";
import { json, readJson } from "../shared/http.mjs";
import { findOpenPullRequest, getBranch, getPullRequestInfo, listMcpTools, listPullRequestFiles, listRepositoryFiles, mergePullRequest, readRepositoryFileContent, readRepositoryFileRange, isFileNotFoundError, describeMissingFile, requiresDeployment } from "../tools/github.mjs";
import { deriveAuthoritativePrState, sanitizeTaskPrTruth } from "./pr-state.mjs";
import { expireTaskIfNeeded, isApprovalExpired } from "./approval-expiry.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { executeTaskDeploy, listWorkerDeployments } from "./deploy.mjs";
import { persistTerminalAuditOrPartial } from "./evidence.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { humanizeToolError } from "./humanize-error.mjs";
import { getGitHubAppStatus, githubAppAccess } from "./github-app.mjs";
import { syncPendingDocsCi } from "./async-ci.mjs";
import { diagnoseTaskIndexForUser } from "./task-diagnostics.mjs";
import { stopRunnerExecution } from "./task-stop.mjs";
import { RUNNING_TASK_STATUSES, TERMINAL_TASK_STATUSES, classifyStaleTask, reconcileStaleTask, clearFinishedTaskRecords } from "./stale-tasks.mjs";
async function repositoryAccess(env, user, repo) {
  if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return { ok: false, status: 403, reason: "invalid_repository" };
  }
  return githubAppAccess(env, user, repo);
}
async function threadReadAccess(env, user, repo) {
  if (user.actorType !== "user") return repositoryAccess(env, user, repo);
  const response = await getGitHubAppStatus(env, user);
  const connection = await response.json();
  if (connection.status === "connected") return repositoryAccess(env, user, repo);
  if (connection.status !== "not_connected" && connection.status !== "needs_setup") {
    return { ok: false, status: 403, reason: "github_app_access_unavailable" };
  }
  const historicalRepos = String(env.AUTH_ALLOWED_REPOS || "").split(",").map((item) => item.trim());
  return historicalRepos.includes(repo)
    ? { ok: true, historicalReadOnly: true }
    : { ok: false, status: 403, reason: "repository_not_available_for_history" };
}
async function threadListAccess(env, user, repo) {
  if (user.actorType !== "service") return threadReadAccess(env, user, repo);
  const allowedRepos = String(env.AUTH_ALLOWED_REPOS || "").split(",").map((item) => item.trim());
  return allowedRepos.includes(repo)
    ? { ok: true, serviceIndexReadOnly: true }
    : { ok: false, status: 403, reason: "repository_not_available_for_service_index" };
}
function authorize(user, capability, resource) {
  return evaluatePolicy({
    principal: { tenantId: user.userId, userId: user.userId, actorId: user.actorId, capabilitySet: [capability], resourceScope: resource },
    capability,
    resource,
  });
}
export async function owned(id, url, env, user, capability, { requireRepositoryAccess = true, localOnly = false } = {}) {
  const repo = url.searchParams.get("repo") || "";
  if (!repo) return { error: json({ error: "repo_required" }, 400) };
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { error: json({ error: "invalid_repository" }, 403) };
  const resource = { tenantId: user.userId, projectId: repo, resourceId: id };
  const policy = authorize(user, capability, resource);
  if (!policy.allowed) return { error: json({ error: "policy_denied" }, 403) };
  let task = null;
  if (localOnly || !requireRepositoryAccess) {
    task = await getTaskRecord(env, user.userId, repo, id);
    if (!task || task.userId !== user.userId || task.repo !== repo || task.taskId !== id) {
      return { error: json({ error: "task_not_found" }, 404) };
    }
  }
  const access = localOnly
    ? { ok: true }
    : requireRepositoryAccess
      ? await repositoryAccess(env, user, repo)
      : await threadReadAccess(env, user, repo);
  if (!access.ok) return { error: json({ error: access.reason, message: access.message || "GitHub App 仓库授权校验未通过。" }, access.status || 403) };
  task ||= await getTaskRecord(env, user.userId, repo, id);
  if (!task || task.userId !== user.userId || task.repo !== repo || task.taskId !== id) {
    return { error: json({ error: "task_not_found" }, 404) };
  }
  return { task, repo, resource };
}
export const diagnoseTaskIndex = (url, env, user) => diagnoseTaskIndexForUser(url, env, user, { threadListAccess, authorize });
export async function listTasks(url, env, user) {
  const singleRepo = url.searchParams.get("repo") || "";
  let repos;
  if (singleRepo) {
    const access = await threadListAccess(env, user, singleRepo);
    if (!access.ok) return json({ error: access.reason, message: access.message || "GitHub App 仓库授权校验未通过。" }, access.status || 403);
    repos = [singleRepo];
  } else {
    const response = await getGitHubAppStatus(env, user);
    const connection = await response.json();
    repos = connection.status === "connected"
      ? connection.repositories.filter((repo) => repo.selected).map((repo) => repo.fullName)
      : user.actorType === "user"
        ? String(env.AUTH_ALLOWED_REPOS || "").split(",").map((repo) => repo.trim()).filter((repo) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
        : [];
  }
  for (const r of repos) {
    if (!authorize(user, "task:read", { tenantId: user.userId, projectId: r, resourceId: "__index__" }).allowed) return json({ error: "policy_denied", message: "当前账号没有查看任务列表的权限。" }, 403);
  }
  let all;
  try { all = (await Promise.all(repos.map((r) => listTaskRecords(env, user.userId, r)))).flat(); }
  catch (error) { return json({ error: "task_index_unavailable", message: humanizeToolError(error, { repo: singleRepo || "已选仓库" }).humanMessage }, 503); }
  const active = [];
  for (const item of all) {
    if (item?.status === "EXPIRED") { await removeTaskIndexEntry(env, user.userId, item.repo, item.taskId); continue; }
    if (isApprovalExpired(item)) {
      const full = await getTaskRecord(env, user.userId, item.repo, item.taskId).catch(() => null);
      if (full) await expireTaskIfNeeded(env, full);
      else await removeTaskIndexEntry(env, user.userId, item.repo, item.taskId);
      continue;
    }
    if (RUNNING_TASK_STATUSES.has(item?.status) && classifyStaleTask(item)) {
      const full = await getTaskRecord(env, user.userId, item.repo, item.taskId).catch(() => null);
      if (full) { const { task: reconciled } = await reconcileStaleTask(env, full); active.push(reconciled); continue; }
    }
    const auth = deriveAuthoritativePrState(item.pr ? item : { ...item, pr: item.prNumber ? { number: item.prNumber, url: item.prUrl, state: item.prState, merged: item.prMerged } : null });
    active.push({ ...item, prState: auth.state, prMerged: auth.merged, mergeSha: auth.mergeSha });
  }
  active.sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    return pinDiff !== 0 ? pinDiff : String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });
  return json({ repos, tasks: active });
}
export async function listRepoFiles(url, env, user) {
  const repo = url.searchParams.get("repo") || "";
  if (!repo) return json({ error: "repo_required" }, 400);
  const access = await repositoryAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "GitHub App 仓库授权校验未通过。" }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: "tree" };
  if (!authorize(user, "github:read", resource).allowed) return json({ error: "policy_denied" }, 403);
  const main = await getBranch(env, repo, "main", { user });
  const headSha = main?.commit?.sha;
  if (typeof headSha !== "string" || !headSha) return json({ error: "branch_head_missing" }, 502);
  const files = await listRepositoryFiles(env, repo, headSha, { user });
  return json({ repo, branch: "main", headSha, files });
}
export async function readRepoFile(url, env, user) {
  const repo = url.searchParams.get("repo") || "";
  const path = url.searchParams.get("path") || "";
  const rawRef = (url.searchParams.get("ref") || url.searchParams.get("branch") || "main").trim();
  if (!repo) return json({ error: "repo_required" }, 400);
  if (!path) return json({ error: "path_required" }, 400);
  if (!rawRef || rawRef.includes("..") || /[\s\\]/.test(rawRef)) return json({ error: "invalid_ref" }, 400);
  const access = await repositoryAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "GitHub App 仓库授权校验未通过。" }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: "file:" + path };
  if (!authorize(user, "github:read", resource).allowed) return json({ error: "policy_denied" }, 403);
  let resolvedSha = rawRef;
  const hasStartLine = url.searchParams.has("start_line") || url.searchParams.has("startLine");
  const hasOffset = url.searchParams.has("offset"), hasLimit = url.searchParams.has("limit");
  const options = hasOffset || hasLimit ? { offset: hasOffset ? Number(url.searchParams.get("offset")) : 0, limit: hasLimit ? Number(url.searchParams.get("limit")) : 64000 } : undefined;
  try {
    if (hasStartLine) {
      const startLine = Number(url.searchParams.get("start_line") || url.searchParams.get("startLine") || 1);
      const endLine = Number(url.searchParams.get("end_line") || url.searchParams.get("endLine") || startLine + 199);
      return json(await readRepositoryFileRange(env, repo, rawRef, path, { startLine, endLine }, { user }));
    }
    if (!/^[a-f0-9]{40}$/i.test(rawRef)) {
      const branch = await getBranch(env, repo, rawRef, { user });
      resolvedSha = branch?.commit?.sha;
      if (typeof resolvedSha !== "string" || !resolvedSha) return json({ error: "branch_head_missing" }, 502);
    }
    return json({ ...(await readRepositoryFileContent(env, repo, resolvedSha, path, options, { user })), branch: rawRef });
  } catch (err) {
    if (isFileNotFoundError(err)) {
      const info = await describeMissingFile(env, repo, rawRef, path, { user });
      return json({ error: "file_not_found_on_branch", branch: rawRef, path, message: info.message, foundInPullRequest: info.foundInPullRequest }, 404);
    }
    throw err;
  }
}
export async function listPlugins(env, user) {
  const response = await getGitHubAppStatus(env, user);
  const connection = await response.json();
  const allowedRepos = connection.status === "connected" ? connection.repositories.filter((repo) => repo.selected).map((repo) => repo.fullName) : [];
  if (!allowedRepos.length) return json({ error: "github_app_not_connected" }, 403);
  const resource = { tenantId: user.userId, projectId: allowedRepos[0], resourceId: "plugins" };
  if (!authorize(user, "github:read", resource).allowed) return json({ error: "policy_denied" }, 403);
  try {
    const tools = await listMcpTools(env);
    return json({ mcp: { service: "my-github-mcp", connected: true, toolCount: tools.length, tools } });
  } catch (error) {
    const safeError = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    return json({ mcp: { service: "my-github-mcp", connected: false, error: safeError, toolCount: 0, tools: [] } });
  }
}

export async function readTask(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:read", { requireRepositoryAccess: false });
  if (r.error) return r.error;
  const expired = await expireTaskIfNeeded(env, r.task); if (expired.expired) return json(sanitizeTaskPrTruth(expired.task));
  const stale = await reconcileStaleTask(env, r.task); if (stale.recovered) return json(sanitizeTaskPrTruth(stale.task));
  if (r.task.status === "AWAITING_APPROVAL" && r.task.ci?.status === "pending") {
    return json(sanitizeTaskPrTruth(await syncPendingDocsCi(env, r.task, { user })));
  }
  return json(sanitizeTaskPrTruth(r.task));
}

function countDiffLines(before, after) {
  const a = typeof before === "string" && before.length ? before.split("\n") : [];
  const b = typeof after === "string" && after.length ? after.split("\n") : [];
  const aSet = new Map();
  for (const line of a) aSet.set(line, (aSet.get(line) || 0) + 1);
  let common = 0;
  for (const line of b) {
    const c = aSet.get(line) || 0;
    if (c > 0) { common += 1; aSet.set(line, c - 1); }
  }
  return { additions: Math.max(0, b.length - common), deletions: Math.max(0, a.length - common) };
}

export async function readDiff(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:read");
  if (r.error) return r.error;
  const raw = Array.isArray(r.task.diff) ? r.task.diff : [];
  const diff = raw.map((item) => {
    const counts = countDiffLines(item?.before, item?.after);
    return {
      ...item,
      additions: Number.isInteger(item?.additions) ? item.additions : counts.additions,
      deletions: Number.isInteger(item?.deletions) ? item.deletions : counts.deletions,
    };
  });
  const totals = diff.reduce((acc, f) => ({ additions: acc.additions + (f.additions || 0), deletions: acc.deletions + (f.deletions || 0) }), { additions: 0, deletions: 0 });
  return json({ taskId: id, repo: r.task.repo, branch: r.task.branch || null, diff, totals, headSha: r.task.headSha, pr: r.task.pr });
}

export async function readTaskLogs(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:read");
  if (r.error) return r.error;
  const events = await auditFor(env, r.task).read();
  const logs = events.map((ev) => ({
    eventId: ev.eventId,
    type: ev.type,
    occurredAt: ev.occurredAt,
    payload: JSON.parse(redactAllSecrets(JSON.stringify(ev.payload || {}), env)),
  }));
  return json({ taskId: id, status: r.task.status, updatedAt: r.task.updatedAt, logs });
}

export async function updateTaskMeta(id, request, url, env, user) {
  const r = await owned(id, url, env, user, "task:advance");
  if (r.error) return r.error;
  const body = await readJson(request);
  const patch = {};
  if (body.customTitle !== undefined) {
    if (body.customTitle !== null && typeof body.customTitle !== "string") return json({ error: "invalid_title" }, 400);
    patch.customTitle = body.customTitle ? body.customTitle.trim().slice(0, 120) : null;
  }
  if (typeof body.pinned === "boolean") patch.pinned = body.pinned;
  if (typeof body.unread === "boolean") patch.unread = body.unread;
  if (typeof body.archived === "boolean") patch.archived = body.archived;
  if (Array.isArray(body.enabledPlugins)) {
    patch.enabledPlugins = body.enabledPlugins.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 32);
  }
  if (!Object.keys(patch).length) return json({ error: "no_valid_fields" }, 400);
  const next = await updateTaskRecord(env, r.task, null, patch);
  return json({ task: next, summary: summarizeTask(next) });
}

export async function duplicateTask(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:create");
  if (r.error) return r.error;
  if (!authorize(user, "task:read", r.resource).allowed) return json({ error: "policy_denied" }, 403);
  const newId = crypto.randomUUID().replace(/-/g, "");
  const now = new Date().toISOString();
  const baseTitle = r.task.customTitle || r.task.instruction || r.task.taskId;
  const copyCorr = deriveCorrelationId({ taskId: newId });
  const prevCtx = r.task.executionContext;
  const copyCtx = prevCtx ? bindExecutionContext({
    principal: prevCtx.identity,
    task: { projectId: r.repo, ref: r.task.ref || "main", taskId: newId, parentTaskId: null, correlationId: copyCorr, operation: "task.duplicate" },
    authorization: { ...prevCtx.authorization, policyDecisionId: crypto.randomUUID(), resourceScope: { tenantId: user.userId, projectId: r.repo, resourceId: newId } },
    control: prevCtx.control,
    evidence: { traceId: crypto.randomUUID(), eventId: crypto.randomUUID(), evidenceRefs: [] },
  }) : undefined;
  const copy = {
    ...structuredClone(r.task), taskId: newId, parentTaskId: null, correlationId: copyCorr, ref: r.task.ref || "main",
    ...(copyCtx ? { executionContext: copyCtx } : {}),
    status: "DELIVERED", version: 1, customTitle: (baseTitle + " (副本)").slice(0, 120),
    pinned: false, unread: false, archived: false, duplicatedFrom: id, createdAt: now, updatedAt: now,
  };
  await createTaskRecord(env, copy);
  return json({ task: copy, summary: summarizeTask(copy) }, 201);
}

export async function moveTask(id, request, url, env, user) {
  const r = await owned(id, url, env, user, "task:advance");
  if (r.error) return r.error;
  const body = await readJson(request);
  const targetRepo = typeof body.targetRepo === "string" ? body.targetRepo.trim() : "";
  if (!targetRepo || targetRepo === r.repo) return json({ error: "invalid_target_repo" }, 400);
  const targetAccess = await repositoryAccess(env, user, targetRepo);
  if (!targetAccess.ok) return json({ error: targetAccess.reason }, targetAccess.status || 403);
  const targetRes = { tenantId: user.userId, projectId: targetRepo, resourceId: id };
  if (!authorize(user, "task:create", targetRes).allowed) return json({ error: "policy_denied" }, 403);
  const at = new Date().toISOString();
  const existingTarget = await getTaskRecord(env, user.userId, targetRepo, id).catch(() => null);
  const prevCtx = r.task.executionContext;
  const rebuiltCtx = prevCtx ? bindExecutionContext({
    principal: prevCtx.identity,
    task: { projectId: targetRepo, ref: r.task.ref || prevCtx.ref || "main", taskId: id, parentTaskId: r.task.parentTaskId ?? null, correlationId: r.task.correlationId || deriveCorrelationId({ taskId: id }), operation: "task.move" },
    authorization: { ...prevCtx.authorization, policyDecisionId: crypto.randomUUID(), resourceScope: targetRes },
    control: prevCtx.control,
    evidence: prevCtx.evidence || { traceId: crypto.randomUUID(), eventId: crypto.randomUUID(), evidenceRefs: [] },
  }) : undefined;
  const movedTask = {
    ...structuredClone(r.task), repo: targetRepo, ref: r.task.ref || rebuiltCtx?.ref || "main",
    ...(rebuiltCtx ? { executionContext: rebuiltCtx } : {}),
    version: Math.max(1, Number(existingTarget?.version || 0) + 1), movedFromRepo: r.repo, movedToRepo: null, updatedAt: at,
  };
  await upsertTaskRecord(env, movedTask);
  if (env?.AUDIT) {
    try {
      const oldEvents = await auditFor(env, r.task).read();
      const targetAudit = auditFor(env, movedTask);
      const targetEvents = await targetAudit.read();
      const seenIds = new Set(targetEvents.map((ev) => ev?.eventId).filter(Boolean));
      for (const ev of oldEvents) {
        if (ev?.eventId && !seenIds.has(ev.eventId)) await targetAudit.write(ev);
      }
      await targetAudit.write(buildEventEnvelope(movedTask, "task.moved", { fromRepo: r.repo, toRepo: targetRepo }));
    } catch {}
  }
  await updateTaskRecord(env, r.task, null, { movedToRepo: targetRepo }).catch(() => {});
  await removeTaskIndexEntry(env, user.userId, r.repo, id);
  return json({ taskId: id, repo: targetRepo, moved: true, task: movedTask, summary: summarizeTask(movedTask) });
}

export async function readTaskPlugins(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:read");
  if (r.error) return r.error;
  const t = r.task;
  const branchName = t.branch || "main", hasMcp = Boolean(env?.MY_GITHUB_MCP && env?.MCP_DISPATCH_TOKEN);
  let branchHeadSha = t.headSha || null, branchLiveError = null;
  const [bRes, livePrRes, openPrRes, dep, mcpRes, connectionResponse] = await Promise.all([
    hasMcp ? getBranch(env, r.repo, branchName, { user }).catch((err) => ({ __err: redactAllSecrets(err instanceof Error ? err.message : String(err), env) })) : Promise.resolve(null),
    t.pr?.number && hasMcp ? getPullRequestInfo(env, r.repo, t.pr.number, { user }).catch(() => null) : Promise.resolve(null),
    t.pr?.number && t.branch && hasMcp ? findOpenPullRequest(env, r.repo, t.branch, "main", { user }).catch(() => null) : Promise.resolve(null),
    listWorkerDeployments(env),
    hasMcp ? listMcpTools(env).then((tools) => ({ service: "my-github-mcp", connected: true, toolCount: tools.length, error: null })).catch((err) => ({ service: "my-github-mcp", connected: false, toolCount: 0, error: redactAllSecrets(err instanceof Error ? err.message : String(err), env) }))
      : Promise.resolve({ service: "my-github-mcp", connected: false, toolCount: 0, error: "mcp_not_configured" }),
    getGitHubAppStatus(env, user),
  ]);
  if (bRes?.__err) branchLiveError = bRes.__err;
  else if (bRes?.commit?.sha) branchHeadSha = bRes.commit.sha;
  const prAuth = deriveAuthoritativePrState(t, livePrRes || openPrRes);
  const connection = await connectionResponse.json();
  const allowedRepos = connection.status === "connected" ? connection.repositories.filter((repo) => repo.selected).map((repo) => repo.fullName) : [];
  return json({
    taskId: id, repo: r.repo,
    repository: {
      name: r.repo, branch: branchName, isDefaultBranch: !t.branch, branchHeadSha, branchLiveError,
      pr: { number: prAuth.number, url: prAuth.url, state: prAuth.state, statusLabel: prAuth.statusLabel, merged: prAuth.merged, mergeSha: prAuth.mergeSha },
    },
    deployment: {
      target: dep.workerName, latestVersionId: dep.versionId, latestDeployedAt: dep.deployedAt, source: dep.source, apiError: dep.apiError,
      taskDeployedVersionId: t.deployedVersionId || null, taskDeployedAt: t.deployedAt || null, needsDeploy: Boolean(t.needsDeploy), deployments: dep.deployments,
    },
    mcp: mcpRes, allowedRepos,
  });
}

export async function approveTask(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:approve");
  if (r.error) return r.error;
  const expired = await expireTaskIfNeeded(env, r.task);
  if (expired.expired) return json({ error: "approval_expired", message: "等待审批已超过 6 小时，审批已过期并从待办列表移除；Diff、PR 与审计证据仍保留可查。", status: "EXPIRED" }, 410);
  if (r.task.status !== "AWAITING_APPROVAL") return json({ error: "task_not_awaiting_approval" }, 409);
  const ci = r.task.ci || {};
  if (ci.status !== "completed" || ci.conclusion !== "success" || !r.task.headSha || ci.headSha !== r.task.headSha) {
    return json({ error: "ci_not_green", message: "当前提交的全部必需 CI 检查尚未确认通过，禁止批准合并。", ciStatus: ci.status || "missing", ciConclusion: ci.conclusion || "unknown", expectedHeadSha: r.task.headSha || null, ciHeadSha: ci.headSha || null }, 409);
  }
  if (r.task.approvedAt || r.task.mergeSha) return json({ error: "approval_already_recorded" }, 409);
  const prNumber = r.task.pr?.number;
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    return json({ error: "pr_missing", message: "未找到关联 PR 编号", status: r.task.status }, 409);
  }
  const auditPolicy = authorize(user, "audit:append", r.resource);
  const advancePolicy = authorize(user, "task:advance", r.resource);
  const mergePolicy = authorize(user, "github:pr:merge", r.resource);
  if (!auditPolicy.allowed || !advancePolicy.allowed || !mergePolicy.allowed) {
    return json({ error: "policy_denied" }, 403);
  }
  const mergeCtx = r.task.executionContext || createExecutionEnvelope({
    user: user.userId, repo: r.repo, ref: r.task.ref || "main", taskId: id,
    parentTaskId: r.task.parentTaskId ?? null, operation: "git.pr.merge", policy: mergePolicy,
  });
  const bindCheck = assertPolicyBinding({
    context: mergeCtx, policyDecision: mergePolicy,
    scope: { principal: user.userId, repo: r.repo, ref: mergeCtx.ref, task: id },
  });
  if (!bindCheck.ok) return json({ error: "policy_denied", reason: bindCheck.reason }, 403);
  try {
    await auditFor(env, r.task).write(buildEventEnvelope(r.task, "git.pr.merge.requested", {
      prNumber, headSha: r.task.headSha || null, branch: r.task.branch || null,
    }));
  } catch {
    return json({ error: "audit_unavailable", message: "合并前审计写入失败，已停止合并。" }, 503);
  }
  let merged;
  try {
    merged = await mergePullRequest(env, r.repo, prNumber, {
      sha: typeof r.task.headSha === "string" && r.task.headSha ? r.task.headSha : undefined,
      mergeMethod: "squash",
      commitTitle: "[V2 Task] " + String(r.task.instruction || ("PR #" + prNumber)).slice(0, 72),
    }, { user });
  } catch (error) {
    const safeError = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    const { machineCode, humanMessage } = humanizeToolError(safeError, { repo: r.repo });
    await auditFor(env, r.task).write(buildEventEnvelope(r.task, "git.pr.merge_failed", { prNumber, error: safeError, machineCode })).catch(() => {});
    return json({ error: "pr_merge_failed", message: humanMessage, status: "AWAITING_APPROVAL" }, 409);
  }
  let paths = Array.isArray(r.task.diff) ? r.task.diff.map((d) => d?.path).filter(Boolean) : [];
  if (!paths.length) {
    try { paths = await listPullRequestFiles(env, r.repo, prNumber, { user }); } catch { paths = []; }
  }
  const needsDeploy = requiresDeployment(paths);
  const at = new Date().toISOString();
  const approvedPayload = { prNumber, url: r.task.pr?.url || null, branch: r.task.branch || null, headSha: r.task.headSha || null, mergeSha: merged.sha, needsDeploy };
  const steps = (r.task.steps || []).map((s) =>
    s.id === "server-approval" ? { ...s, status: "completed", evidence: { approvedBy: user.userId, at, prNumber, mergeSha: merged.sha } } : s
  );
  const persisted = await persistTerminalAuditOrPartial({
    env, task: r.task,
    events: [{ type: "task.approved", payload: approvedPayload }, { type: "git.pr.merged", payload: approvedPayload }],
    patch: { approvedAt: at, approvedBy: user.userId, mergedAt: at, mergeSha: merged.sha, needsDeploy, deployRequestedAt: null, pr: { ...r.task.pr, merged: true, mergeSha: merged.sha }, steps },
    sideEffect: "pr_merge", completeOp: "git.pr.merged", partialOp: "git.pr.merge.audit_partial",
    partialMessage: "PR 已合并但终态审计写入失败，任务已标记 partial 待恢复。",
    responseFields: { prNumber, mergeSha: merged.sha },
  });
  if (!persisted.ok) return persisted.response;
  const next = persisted.task;
  return json({
    taskId: id, status: next.status, approved: true, merged: true, prNumber, mergeSha: merged.sha, needsDeploy,
    message: needsDeploy
      ? "PR #" + prNumber + " 已合并（" + merged.sha.slice(0, 8) + "）。此次变更涉及 V2 自身代码，可点击「申请部署」直接发布新版本。"
      : "PR #" + prNumber + " 已合并（" + merged.sha.slice(0, 8) + "）。此次仅为文档变更，无需部署。",
  });
}

export async function requestDeploy(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:approve");
  if (r.error) return r.error;
  if (r.task.status !== "DELIVERED" || !r.task.mergeSha) return json({ error: "task_not_merged" }, 409);
  if (!r.task.needsDeploy) return json({ error: "deploy_not_needed_for_docs" }, 409);
  if (!authorize(user, "audit:append", r.resource).allowed || !authorize(user, "task:advance", r.resource).allowed) {
    return json({ error: "policy_denied", message: "当前账号没有申请这项任务生产部署的权限；任务状态未改变，也没有触发部署。" }, 403);
  }
  if (r.task.deployedVersionId) {
    return json({
      taskId: id, deployed: true, deployRequested: true,
      deployedAt: r.task.deployedAt, versionId: r.task.deployedVersionId, mergeSha: r.task.mergeSha,
      message: "该任务已完成部署（Version ID：" + r.task.deployedVersionId + "）。",
    });
  }
  return executeTaskDeploy(r.task, r.resource, env, user);
}

export async function cancelTask(id, url, env, user, options = {}) {
  const r = await owned(id, url, env, user, "task:cancel");
  if (r.error) return r.error;
  if (["DELIVERED", "PARTIALLY_DELIVERED", "BLOCKED", "FAILED", "CANCELLED", "TIMED_OUT", "EXPIRED"].includes(r.task.status) && !r.task.pendingAction) {
    return json({ error: "task_not_cancellable", message: "当前任务已结束（" + r.task.status + "），已不能取消；已有文件改动仍保留在分支中。" }, 409);
  }
  if (!authorize(user, "audit:append", r.resource).allowed || !authorize(user, "task:advance", r.resource).allowed) return json({ error: "policy_denied" }, 403);
  const voidedApprovals = r.task.pendingAction?.status === "pending" ? 1 : 0;
  try { await auditFor(env, r.task).write(buildEventEnvelope(r.task, "task.cancel.requested", { voidedApprovals })); }
  catch { return json({ error: "audit_unavailable", message: "取消前审计写入失败，已停止。" }, 503); }
  const { runnerRunId, runnerCancelled, residualProcesses } = await stopRunnerExecution(env, user, r.repo, r.task, options);
  const stopReport = { voidedApprovals, runnerRunId, runnerCancelled, residualProcesses };
  console.log(JSON.stringify({ event: "task_stop_report", taskId: id, ...stopReport }));
  const next = await updateTaskRecord(env, r.task, "CANCELLED", { cancelRequestedAt: new Date().toISOString(), cancelledTurnId: r.task.chatTurn?.turnId || r.task.lastTurnId || "cancelled", ...((r.task.chatTurn && !["done","failed","cancelled"].includes(r.task.chatTurn.state)) ? { chatTurn: { ...r.task.chatTurn, state: "cancelled", pendingAction: null, leaseId: null, leaseUntil: null, updatedAt: new Date().toISOString() } } : {}), pendingAction: null, stopReport });
  return json({ taskId: id, status: next.status, ...stopReport });
}

export { RUNNING_TASK_STATUSES, TERMINAL_TASK_STATUSES };
export async function deleteTask(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:delete", { localOnly: true });
  if (r.error) return r.error;
  const stopFirst = url.searchParams.get("stopFirst") === "1";
  if (RUNNING_TASK_STATUSES.has(r.task.status)) {
    if (!stopFirst) return json({ error: "task_running_not_deletable", message: "运行中的任务禁止删除，请先停止任务或等待完成。", status: r.task.status }, 409);
    if (!authorize(user, "task:cancel", r.resource).allowed || !authorize(user, "task:advance", r.resource).allowed) return json({ error: "policy_denied" }, 403);
    try { await auditFor(env, r.task).write(buildEventEnvelope(r.task, "task.cancel.requested", { reason: "delete_stop_first" })); }
    catch { return json({ error: "audit_unavailable", message: "停止任务前审计写入失败，已停止删除。" }, 503); }
    r.task = await updateTaskRecord(env, r.task, "CANCELLED", { cancelRequestedAt: new Date().toISOString(), pendingAction: null });
  }
  if (!authorize(user, "audit:append", r.resource).allowed) return json({ error: "policy_denied" }, 403);
  try { await auditFor(env, r.task).write(buildEventEnvelope(r.task, "task.deleted", { repo: r.repo, status: r.task.status, deletedBy: user.userId })); } catch { return json({ error: "audit_unavailable", message: "删除前审计写入失败，已停止删除。" }, 503); }
  try { await deleteTaskRecord(env, user.userId, r.repo, id); } catch (error) { if (error?.status === 404) return json({ error: "task_not_found" }, 404); throw error; }
  return json({ taskId: id, repo: r.repo, deleted: true, stoppedFirst: stopFirst && r.task.status === "CANCELLED" });
}

// Clear every finished task in one repo (running tasks are never touched).
export async function clearFinishedTasks(url, env, user) {
  const repo = url.searchParams.get("repo") || "";
  if (!repo) return json({ error: "repo_required" }, 400); if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return json({ error: "invalid_repository" }, 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: "__clear_finished__" }; if (!authorize(user, "task:delete", resource).allowed || !authorize(user, "audit:append", resource).allowed) return json({ error: "policy_denied" }, 403);
  return json({ repo, ...(await clearFinishedTaskRecords(env, user, repo)) }); }
