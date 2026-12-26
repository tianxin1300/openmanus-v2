import { callGithubMcpTool } from "../tools/github.mjs";
import { getTaskRecord, updateTaskRecord, scheduleDeployFollowUp } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { githubAppAccess, githubAppAccessForTask } from "./github-app.mjs";
import { evaluatePolicy } from "../policy/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { json, readJson } from "../shared/http.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { scheduleTaskAlarm } from "../workflow/alarm-scheduler.mjs";

async function cfJson(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { Authorization: "Bearer " + token, ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.success === false) {
    const message = Array.isArray(data?.errors) && data.errors.length
      ? data.errors.map((error) => error.message || error.code).join("; ")
      : "cloudflare_http_" + res.status;
    throw new Error(message);
  }
  return data;
}

function authorize(user, capability, resource) {
  return evaluatePolicy({
    principal: { tenantId: user.userId, userId: user.userId, actorId: user.actorId, capabilitySet: [capability], resourceScope: resource },
    capability, resource,
  });
}

function workflowUrl(repo) {
  return "https://github.com/" + repo + "/actions/workflows/ci.yml";
}

async function dispatchProductionWorkflow(env, repo, { source, taskId = "", expectedMergeSha = "", mode = "deploy-manual", targetVersionId = "" } = {}) {
  await callGithubMcpTool(env, "dispatch_workflow", {
    repo,
    target_workflow: "ci.yml",
    target_ref: "main",
    target_inputs: {
      mode: String(mode),
      source: String(source || "app-manual"),
      task_id: String(taskId || ""),
      expected_merge_sha: String(expectedMergeSha || ""),
      target_version_id: String(targetVersionId || ""),
    },
  }, { authorizedRepos: [repo] });
  return { workflowUrl: workflowUrl(repo), source: String(source || "app-manual"), mode: String(mode), targetVersionId: String(targetVersionId || "") };
}

export async function listWorkerDeployments(env) {
  const workerName = String(env.CF_WORKER_NAME || "openmanus-v2");
  const accountId = String(env.CF_ACCOUNT_ID || "09ed899db903b3657d82a62425f6afec");
  let versionId = env.CF_VERSION_METADATA?.id || "";
  let deployedAt = env.CF_VERSION_METADATA?.timestamp || null;
  let source = versionId ? "version_metadata" : "unavailable";
  let apiError = null;
  let deployments = [];
  if (typeof env.CLOUDFLARE_API_TOKEN === "string" && env.CLOUDFLARE_API_TOKEN) {
    try {
      const data = await cfJson(
        "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/workers/scripts/" + workerName + "/deployments",
        env.CLOUDFLARE_API_TOKEN
      );
      deployments = (Array.isArray(data?.result?.deployments) ? data.result.deployments : []).slice(0, 10).map((item) => ({
        deploymentId: item?.id || null,
        versionId: item?.versions?.[0]?.version_id || null,
        createdOn: item?.created_on || null,
        source: item?.source || null,
        trafficPercent: (Array.isArray(item?.versions) ? item.versions : []).reduce((sum, version) => sum + (Number(version?.percentage) || 0), 0),
      }));
      if (deployments[0]?.versionId) {
        versionId = deployments[0].versionId;
        deployedAt = deployments[0].createdOn || deployedAt;
        source = "cloudflare_deployments_api";
      }
    } catch (error) {
      apiError = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    }
  }
  return { workerName, accountId, versionId: versionId || null, deployedAt, source, deployments, apiError };
}

export async function getRuntimeStatus(env, user) {
  const workerName = String(env.CF_WORKER_NAME || "openmanus-v2");
  const resource = { tenantId: user.userId, projectId: workerName, resourceId: "runtime" };
  if (!authorize(user, "task:read", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有读取生产运行状态的权限。" }, 403);
  const deployment = await listWorkerDeployments(env);
  return json({
    workerName: deployment.workerName,
    accountId: deployment.accountId,
    status: "active",
    versionId: deployment.versionId,
    deployedAt: deployment.deployedAt,
    source: deployment.source,
    deployments: deployment.deployments,
    ...(deployment.apiError ? { apiError: deployment.apiError } : {}),
    bindings: {
      mcp: Boolean(env.MY_GITHUB_MCP),
      tasksDo: Boolean(env.TASKS),
      connectionsDo: Boolean(env.CONNECTIONS),
      auditDo: Boolean(env.AUDIT),
      assets: Boolean(env.ASSETS),
      deployDispatch: Boolean(env.MY_GITHUB_MCP && env.MCP_DISPATCH_TOKEN),
    },
  });
}


function toolPayload(result) {
  if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = result?.content?.find((item) => item.type === "text")?.text;
  if (typeof text !== "string") return result;
  try { return JSON.parse(text); } catch { return text; }
}

export async function scheduleDeployFollowUpAlarm(state, task) {
  if (task?.deployStatus !== "pending") return;
  await scheduleTaskAlarm(state.storage, "deploy", Date.now() + 15000);
}

export async function syncPendingDeployment(env, task) {
  if (!task || task.deployStatus !== "pending") return task;
  const requestedMs = Date.parse(task.deployRequestedAt || "");
  const taskId = task.taskId;
  const scope = { authorizedRepos: [task.repo] };
  try {
    const listing = toolPayload(await callGithubMcpTool(env, "list_runs", {
      repo: task.repo, branch: "main", event: "workflow_dispatch",
      ...(Number.isFinite(requestedMs) ? { created: ">=" + new Date(requestedMs - 60000).toISOString() } : {}),
      per_page: 20, page: 1,
    }, scope));
    const runs = Array.isArray(listing) ? listing : listing?.workflow_runs || listing?.runs || [];
    const run = runs.find((item) => item.event === "workflow_dispatch"
      && String(item.display_title || item.name || "").includes(taskId)
      && (!Number.isFinite(requestedMs) || Date.parse(item.created_at || "") >= requestedMs - 60000));
    if (!run) {
      if (Number.isFinite(requestedMs) && Date.now() - requestedMs > 15 * 60 * 1000) {
        const unconfirmed = await updateTaskRecord(env, task, null, {
          deployStatus: "unconfirmed", deployError: "超过 15 分钟仍未找到与本次请求对应的生产部署运行记录；部署结果未确认，未使用当前生产 Version 代替。请检查本次部署流水线。",
          deployUnconfirmedAt: new Date().toISOString(), deployCheckedAt: new Date().toISOString(),
        });
        await auditFor(env, unconfirmed).write(buildEventEnvelope(unconfirmed, "task.deploy.unconfirmed", { reason: "workflow_run_not_found" }));
        return unconfirmed;
      }
      return task;
    }
    const runPatch = {
      deployRunId: run.id || null, deployRunUrl: run.html_url || workflowUrl(task.repo),
      deployLastCheckedAt: new Date().toISOString(),
    };
    if (run.status !== "completed") return await updateTaskRecord(env, task, null, runPatch);
    if (run.conclusion !== "success") {
      const failed = await updateTaskRecord(env, task, null, {
        ...runPatch, deployStatus: "failed",
        deployError: "生产部署流水线未通过，不能确认新版本已上线。请查看运行记录并处理失败步骤。",
      });
      await auditFor(env, failed).write(buildEventEnvelope(failed, "task.deploy.failed", { runId: run.id, runUrl: run.html_url || null, conclusion: run.conclusion || "failure" }));
      return failed;
    }

    let versionId = "";
    let deploymentId = "";
    let trafficPercent = null;
    try {
      const jobsData = toolPayload(await callGithubMcpTool(env, "list_run_jobs", {
        repo: task.repo, run_id: run.id, filter: "latest", per_page: 100, page: 1,
      }, scope));
      const jobs = Array.isArray(jobsData) ? jobsData : jobsData?.jobs || [];
      const deployJob = jobs.find((job) => job.name === "deploy" && job.conclusion === "success");
      if (deployJob?.id) {
        const logData = toolPayload(await callGithubMcpTool(env, "get_job_logs", { repo: task.repo, job_id: deployJob.id }, scope));
        const logs = typeof logData === "string" ? logData : String(logData?.logs || "");
        versionId = logs.match(/candidate_version_id=([0-9a-f-]{36})/i)?.[1] || "";
        deploymentId = logs.match(/candidate_deployment_id=([0-9a-f-]{36})/i)?.[1] || "";
        const trafficMatch = logs.match(/candidate_traffic_percent=(\d{1,3})/i);
        trafficPercent = trafficMatch ? Number(trafficMatch[1]) : null;
      }
    } catch {}
    if (!versionId || !deploymentId || !Number.isFinite(trafficPercent) || trafficPercent < 0 || trafficPercent > 100) {
      const unconfirmed = await updateTaskRecord(env, task, null, {
        ...runPatch, deployStatus: "unconfirmed", deployUnconfirmedAt: new Date().toISOString(),
        deployError: "本次部署流水线已结束，但无法从本次运行日志解析出 Version、Deployment ID 和实际流量；部署结果未确认，未使用当前生产 Version 或默认流量代替。",
      });
      await auditFor(env, unconfirmed).write(buildEventEnvelope(unconfirmed, "task.deploy.unconfirmed", {
        runId: run.id, runUrl: run.html_url || null, hasVersionId: Boolean(versionId),
        hasDeploymentId: Boolean(deploymentId), trafficPercent,
      }));
      return unconfirmed;
    }

    const completed = await updateTaskRecord(env, task, null, {
      ...runPatch, deployStatus: "completed", deployError: null,
      deployedVersionId: versionId, deployedAt: run.updated_at || new Date().toISOString(),
      deployDeploymentId: deploymentId, deployTrafficPercent: trafficPercent,
    });
    await auditFor(env, completed).write(buildEventEnvelope(completed, "task.deploy.completed", {
      source: completed.deploySource || "task-deploy", versionId, deploymentId: deploymentId || null,
      trafficPercent, runId: run.id, runUrl: run.html_url || null,
    }));
    return completed;
  } catch (error) {
    const detail = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    const updated = await updateTaskRecord(env, task, null, { deployLastError: detail, deployLastCheckedAt: new Date().toISOString() }).catch(() => task);
    if (Number.isFinite(requestedMs) && Date.now() - requestedMs > 15 * 60 * 1000) {
      return updateTaskRecord(env, updated, null, {
        deployStatus: "unconfirmed", deployUnconfirmedAt: new Date().toISOString(),
        deployError: "超过等待期限仍无法读取与本次请求对应的部署运行记录；部署结果未确认，未使用当前生产 Version 代替。请检查部署流水线。",
      });
    }
    return updated;
  }
}

export async function executeTaskDeploy(task, resource, env, user) {
  const access = await githubAppAccessForTask(env, task, task.repo);
  if (!access.ok) return json({ message: access.message || "GitHub App 仓库授权校验未通过；底层原因已记录在审计中。" }, access.status || 403);
  if (!authorize(user, "task:approve", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有触发生产部署的权限；本次没有触发部署。" }, 403);
  if (task.deployedVersionId) {
    return json({
      taskId: task.taskId, deployed: true, deployRequested: true,
      deployedAt: task.deployedAt, versionId: task.deployedVersionId, mergeSha: task.mergeSha,
      message: "该任务已部署，生产版本为 " + task.deployedVersionId + "。",
    });
  }
  if (task.deployStatus === "pending" && task.deployWorkflowUrl) {
    return json({
      taskId: task.taskId, deployed: false, deployRequested: true, status: "pending",
      workflowUrl: task.deployWorkflowUrl, source: task.deploySource || "task-deploy",
      message: "这项任务的部署请求已在生产流水线排队，无需重复提交。查看：[部署流水线](" + task.deployWorkflowUrl + ")。",
    }, 202);
  }
  const requestedAt = new Date().toISOString();
  try {
    await auditFor(env, task).write(buildEventEnvelope(task, "task.deploy.requested", {
      prNumber: task.pr?.number || null, mergeSha: task.mergeSha || null, source: "task-deploy",
    }));
    const dispatched = await dispatchProductionWorkflow(env, task.repo, {
      source: "task-deploy", taskId: task.taskId, expectedMergeSha: task.mergeSha || "",
    });
    const updated = await updateTaskRecord(env, task, null, {
      deployRequestedAt: requestedAt, deployStatus: "pending", deploySource: dispatched.source,
      deployWorkflowUrl: dispatched.workflowUrl, deployExpectedMergeSha: task.mergeSha || null,
    });
    let trackingWarning = "";
    try { await scheduleDeployFollowUp(env, updated); }
    catch (error) { trackingWarning = "部署请求已提交，但未能安排状态回查，请人工核验本次流水线。"; await updateTaskRecord(env, updated, null, { deployTrackingError: redactAllSecrets(error instanceof Error ? error.message : String(error), env) }); }
    return json({
      taskId: task.taskId, deployed: false, deployRequested: true, status: "pending",
      source: dispatched.source, workflowUrl: dispatched.workflowUrl,
      mergeSha: task.mergeSha || null,
      message: "已把这项任务的部署请求交给生产流水线。流水线会按同一部署队列执行并核验本次 Version 和实际流量；" + (trackingWarning ? trackingWarning + " " : "") + "查看：[部署流水线](" + dispatched.workflowUrl + ")。",
      taskVersion: updated.version,
    }, 202);
  } catch (error) {
    const detail = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    await auditFor(env, task).write(buildEventEnvelope(task, "task.deploy.dispatch_failed", { reason: detail })).catch(() => {});
    return json({ message: "无法提交生产部署请求，生产环境没有被本次请求修改。请检查 GitHub Actions 部署权限后重试；底层原因已记录在审计中。" }, 502);
  }
}

export async function rollbackRuntimeManual(request, env, user) {
  const body = await readJson(request).catch(() => ({}));
  const repo = typeof body?.repo === "string" ? body.repo.trim() : "";
  const targetVersionId = typeof body?.targetVersionId === "string" ? body.targetVersionId.trim() : "";
  if (!repo) return json({ error: "repo_required", message: "请先选择要回滚的仓库。" }, 400);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetVersionId)) {
    return json({ error: "rollback_version_required", message: "必须提供有效的 Cloudflare Worker Version ID；未触发回滚。" }, 400);
  }
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ message: access.message || "GitHub App 仓库授权校验未通过；没有触发回滚。" }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: "runtime:rollback" };
  if (!authorize(user, "task:approve", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有触发生产回滚的权限；本次没有触发回滚。" }, 403);
  const deployment = await listWorkerDeployments(env);
  if (deployment.apiError || !deployment.deployments.length) {
    return json({ error: "rollback_history_unavailable", message: "无法读取生产 Worker Version 历史；未触发回滚。请先恢复只读部署历史访问。" }, 503);
  }
  if (!deployment.deployments.some((item) => item.versionId === targetVersionId)) {
    return json({ error: "rollback_version_not_found", message: "目标 Version 不在最近可核验的生产部署历史中；未触发回滚。" }, 404);
  }
  const auditTask = { userId: user.userId, repo, taskId: String(body?.taskId || "manual-rollback-" + crypto.randomUUID()) };
  try {
    await auditFor(env, auditTask).write(buildEventEnvelope(auditTask, "runtime.rollback.requested", {
      source: "app-manual", targetVersionId, currentVersionId: deployment.versionId || null,
    }));
    const dispatched = await dispatchProductionWorkflow(env, repo, {
      source: "app-manual-rollback", taskId: auditTask.taskId, mode: "rollback-manual", targetVersionId,
    });
    return json({
      rollbackRequested: true, status: "pending", targetVersionId,
      source: dispatched.source, workflowUrl: dispatched.workflowUrl,
      message: "已将回滚请求交给生产部署流水线。目标 Version 已先在 Cloudflare 部署历史中核验；流水线会串行执行回滚、确认 100% 流量并运行生产冒烟。查看：[回滚流水线](" + dispatched.workflowUrl + ")。",
    }, 202);
  } catch (error) {
    const detail = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    await auditFor(env, auditTask).write(buildEventEnvelope(auditTask, "runtime.rollback.dispatch_failed", { targetVersionId, reason: detail })).catch(() => {});
    return json({ message: "无法提交生产回滚请求；生产环境没有被本次请求修改。底层原因已记录在审计中。" }, 502);
  }
}

export async function deployRuntimeManual(request, env, user) {
  const body = await readJson(request).catch(() => ({}));
  const repo = typeof body?.repo === "string" ? body.repo.trim() : "";
  const taskId = typeof body?.taskId === "string" ? body.taskId.trim() : "";
  if (!repo) return json({ error: "repo_required", message: "请先选择要部署的仓库。" }, 400);
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ message: access.message || "GitHub App 仓库授权校验未通过；底层原因已记录在审计中。" }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: "runtime:deploy" };
  if (!authorize(user, "task:approve", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有触发生产部署的权限；本次没有触发部署。" }, 403);
  const linkedTask = taskId ? await getTaskRecord(env, user.userId, repo, taskId) : null;
  if (taskId && (!linkedTask || linkedTask.userId !== user.userId || linkedTask.repo !== repo || linkedTask.status !== "DELIVERED" || !linkedTask.mergeSha)) return json({ error: "deploy_task_not_ready", message: "只能将手动部署关联到当前账号下已合并交付的任务；未触发部署。" }, 409);
  const auditTask = linkedTask || { userId: user.userId, repo, taskId: "manual-deploy-" + crypto.randomUUID() };
  let dispatched;
  try {
    await auditFor(env, auditTask).write(buildEventEnvelope(auditTask, "runtime.deploy.requested", { source: "app-manual", taskId: linkedTask?.taskId || null, mergeSha: linkedTask?.mergeSha || null }));
    dispatched = await dispatchProductionWorkflow(env, repo, { source: "app-manual", taskId: linkedTask?.taskId || "", expectedMergeSha: linkedTask?.mergeSha || "" });
  } catch (error) {
    const detail = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    await auditFor(env, auditTask).write(buildEventEnvelope(auditTask, "runtime.deploy.dispatch_failed", { reason: detail })).catch(() => {});
    return json({ message: "无法提交手动部署请求，尚未确认生产流水线已启动。请检查 GitHub Actions 部署权限后重试；底层原因已记录在审计中。" }, 502);
  }
  let trackingWarning = "";
  if (linkedTask) {
    try {
      const pending = await updateTaskRecord(env, linkedTask, null, { deployStatus: "pending", deploySource: "app-manual", deployRequestedAt: new Date().toISOString(), deployExpectedMergeSha: linkedTask.mergeSha, deployRunUrl: dispatched.workflowUrl, deployWorkflowUrl: dispatched.workflowUrl, deployError: null });
      await scheduleDeployFollowUp(env, pending);
    } catch (error) {
      trackingWarning = "部署请求已提交，但任务卡状态回写或状态回查调度失败，请人工核验本次流水线；系统没有把它标记为部署完成。";
      await auditFor(env, auditTask).write(buildEventEnvelope(auditTask, "runtime.deploy.tracking_failed", { reason: redactAllSecrets(error instanceof Error ? error.message : String(error), env) })).catch(() => {});
    }
  }
  return json({
    deployed: false, deployRequested: true, status: "pending", taskId: linkedTask?.taskId || null,
    source: dispatched.source, workflowUrl: dispatched.workflowUrl,
    message: "已提交应用内手动部署请求。它与 main 自动部署共用同一生产队列，不会并发覆盖；任务卡会记录部署来源与等待状态，完成后会核验本次运行的 Version 和流量。" + (trackingWarning ? " " + trackingWarning : "") + " 查看：[部署流水线](" + dispatched.workflowUrl + ")。",
  }, 202);
}
