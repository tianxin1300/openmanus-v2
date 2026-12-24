import { callGithubMcpTool } from "../tools/github.mjs";
import { updateTaskRecord } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { githubAppAccess, githubAppAccessForTask } from "./github-app.mjs";
import { evaluatePolicy } from "../policy/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { json, readJson } from "../shared/http.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";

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

async function dispatchProductionWorkflow(env, repo, { source, taskId = "", expectedMergeSha = "" } = {}) {
  await callGithubMcpTool(env, "dispatch_workflow", {
    repo,
    target_workflow: "ci.yml",
    target_ref: "main",
    target_inputs: {
      mode: "deploy-manual",
      source: String(source || "app-manual"),
      task_id: String(taskId || ""),
      expected_merge_sha: String(expectedMergeSha || ""),
    },
  }, { authorizedRepos: [repo] });
  return { workflowUrl: workflowUrl(repo), source: String(source || "app-manual") };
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
  if (!authorize(user, "task:read", resource).allowed) return json({ error: "policy_denied" }, 403);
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

export async function executeTaskDeploy(task, resource, env, user) {
  const access = await githubAppAccessForTask(env, task, task.repo);
  if (!access.ok) return json({ error: access.errorCode || "github_installation_validation_failed", message: access.reason }, access.status || 403);
  if (!authorize(user, "task:approve", resource).allowed) return json({ error: "policy_denied" }, 403);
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
    return json({
      taskId: task.taskId, deployed: false, deployRequested: true, status: "pending",
      source: dispatched.source, workflowUrl: dispatched.workflowUrl,
      mergeSha: task.mergeSha || null,
      message: "已把这项任务的部署请求交给生产流水线。流水线会按同一部署队列执行并核验生产版本；查看：[部署流水线](" + dispatched.workflowUrl + ")。",
      taskVersion: updated.version,
    }, 202);
  } catch (error) {
    const detail = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    await auditFor(env, task).write(buildEventEnvelope(task, "task.deploy.dispatch_failed", { reason: detail })).catch(() => {});
    return json({ error: "deploy_dispatch_failed", message: "无法提交生产部署请求，生产环境没有被本次请求修改。请检查部署流水线权限后重试。" }, 502);
  }
}

export async function deployRuntimeManual(request, env, user) {
  const body = await readJson(request).catch(() => ({}));
  const repo = typeof body?.repo === "string" ? body.repo.trim() : "";
  if (!repo) return json({ error: "repo_required", message: "请先选择要部署的仓库。" }, 400);
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ error: access.errorCode || "github_installation_validation_failed", message: access.reason }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: "runtime:deploy" };
  if (!authorize(user, "task:approve", resource).allowed) return json({ error: "policy_denied" }, 403);
  const auditTask = { userId: user.userId, repo, taskId: "manual-deploy-" + crypto.randomUUID() };
  try {
    await auditFor(env, auditTask).write(buildEventEnvelope(auditTask, "runtime.deploy.requested", { source: "app-manual" }));
    const dispatched = await dispatchProductionWorkflow(env, repo, { source: "app-manual" });
    return json({
      deployed: false, deployRequested: true, status: "pending",
      source: dispatched.source, workflowUrl: dispatched.workflowUrl,
      message: "已提交应用内手动部署请求。它与 main 自动部署共用同一生产队列，不会并发覆盖；完成后流水线会报告生产 Version。查看：[部署流水线](" + dispatched.workflowUrl + ")。",
    }, 202);
  } catch (error) {
    const detail = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    await auditFor(env, auditTask).write(buildEventEnvelope(auditTask, "runtime.deploy.dispatch_failed", { reason: detail })).catch(() => {});
    return json({ error: "deploy_dispatch_failed", message: "无法提交手动部署请求，生产环境没有被本次请求修改。请检查部署流水线权限后重试。" }, 502);
  }
}
