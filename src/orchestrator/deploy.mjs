import { getBranch, listAllRepositoryBlobs, readRepositoryFileContent } from "../tools/github.mjs";
import { updateTaskRecord } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { githubAppAccess, githubAppAccessForTask } from "./github-app.mjs";
import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { createExecutionEnvelope } from "../contracts/v1/execution-context.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { persistTerminalAuditOrPartial } from "./evidence.mjs";
import { json, readJson } from "../shared/http.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

function mimeFor(path) {
  const idx = path.lastIndexOf(".");
  return idx >= 0 ? MIME[path.slice(idx).toLowerCase()] || "application/octet-stream" : "application/octet-stream";
}

function toBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function assetHash32(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function cfJson(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { Authorization: "Bearer " + token, ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.success === false) {
    const errText = Array.isArray(data?.errors) && data.errors.length
      ? data.errors.map((e) => e.message || e.code).join("; ")
      : "cloudflare_http_" + res.status;
    throw new Error(errText);
  }
  return data;
}

function authorize(user, capability, resource) {
  return evaluatePolicy({
    principal: { tenantId: user.userId, userId: user.userId, actorId: user.actorId, capabilitySet: [capability], resourceScope: resource },
    capability,
    resource,
  });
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
      const raw = Array.isArray(data?.result?.deployments) ? data.result.deployments : [];
      deployments = raw.slice(0, 10).map((d) => ({
        deploymentId: d?.id || null,
        versionId: d?.versions?.[0]?.version_id || null,
        createdOn: d?.created_on || null,
        source: d?.source || null,
      }));
      const latest = deployments[0];
      if (latest?.versionId) {
        versionId = latest.versionId;
        deployedAt = latest.createdOn || deployedAt;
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
  const policy = authorize(user, "task:read", { tenantId: user.userId, projectId: workerName, resourceId: "runtime" });
  if (!policy.allowed) return json({ error: "policy_denied" }, 403);
  const dep = await listWorkerDeployments(env);
  return json({
    workerName: dep.workerName,
    accountId: dep.accountId,
    status: "active",
    versionId: dep.versionId,
    deployedAt: dep.deployedAt,
    source: dep.source,
    deployments: dep.deployments,
    ...(dep.apiError ? { apiError: dep.apiError } : {}),
    bindings: {
      mcp: Boolean(env.MY_GITHUB_MCP),
      tasksDo: Boolean(env.TASKS),
      auditDo: Boolean(env.AUDIT),
      assets: Boolean(env.ASSETS),
      deployEnabled: Boolean(env.CLOUDFLARE_API_TOKEN),
    },
  });
}

async function uploadAssets(accountId, workerName, token, assetFiles) {
  const encoder = new TextEncoder();
  const manifest = {};
  const byHash = new Map();
  for (const file of assetFiles) {
    const assetPath = "/" + file.path.replace(/^frontend\//, "");
    const bytes = encoder.encode(file.content);
    const hash = await assetHash32(bytes);
    manifest[assetPath] = { hash, size: bytes.length };
    byHash.set(hash, { b64: toBase64(bytes), mime: mimeFor(file.path) });
  }
  const session = await cfJson(
    "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/workers/scripts/" + workerName + "/assets-upload-session",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ manifest }),
    }
  );
  let jwt = session?.result?.jwt;
  const buckets = Array.isArray(session?.result?.buckets) ? session.result.buckets : [];
  for (const bucket of buckets) {
    const form = new FormData();
    for (const h of bucket) {
      const item = byHash.get(h);
      if (item) form.append(h, new Blob([item.b64], { type: item.mime }), h);
    }
    const up = await cfJson(
      "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/workers/assets/upload?base64=true",
      jwt,
      { method: "POST", body: form }
    );
    if (up?.result?.jwt) jwt = up.result.jwt;
  }
  return jwt;
}

export async function executeTaskDeploy(task, resource, env, user) {
  const access = await githubAppAccessForTask(env, task, task.repo);
  if (!access.ok) return json({ error: access.reason }, access.status || 403);
  const token = env.CLOUDFLARE_API_TOKEN;
  if (typeof token !== "string" || !token) {
    const at = new Date().toISOString();
    try {
      await auditFor(env, task).write(buildEventEnvelope(task, "task.deploy.requested", { prNumber: task.pr?.number, mergeSha: task.mergeSha }));
    } catch {
      return json({ error: "audit_unavailable", message: "部署前审计写入失败，已停止部署。" }, 503);
    }
    await updateTaskRecord(env, task, "DELIVERED", { deployRequestedAt: at });
    return json({
      taskId: task.taskId,
      deployRequested: true,
      deployed: false,
      deployRequestedAt: at,
      mergeSha: task.mergeSha,
      message: "已记录部署授权请求（合并 SHA：" + String(task.mergeSha || "").slice(0, 8) + "）。",
    });
  }
  const accountId = String(env.CF_ACCOUNT_ID || "09ed899db903b3657d82a62425f6afec");
  const workerName = String(env.CF_WORKER_NAME || "openmanus-v2");
  const at = new Date().toISOString();
  const deployPolicy = authorize(user, "task:approve", resource);
  const deployCtx = task.executionContext || createExecutionEnvelope({
    user: user.userId, repo: task.repo, ref: task.ref || "main", taskId: task.taskId,
    parentTaskId: task.parentTaskId ?? null, operation: "deploy.cloudflare", policy: deployPolicy,
  });
  const bindCheck = assertPolicyBinding({
    context: deployCtx, policyDecision: deployPolicy,
    scope: { principal: user.userId, repo: task.repo, ref: deployCtx.ref, task: task.taskId },
  });
  if (!bindCheck.ok) return json({ error: "policy_denied", reason: bindCheck.reason }, 403);
  try {
    await auditFor(env, task).write(buildEventEnvelope(task, "task.deploy.requested", { prNumber: task.pr?.number || null, mergeSha: task.mergeSha || null }));
  } catch {
    return json({ error: "audit_unavailable", message: "部署前审计写入失败，已停止部署。" }, 503);
  }

  try {
    const main = await getBranch(env, task.repo, "main", { task });
    const mainSha = main?.commit?.sha;
    if (typeof mainSha !== "string" || !mainSha) throw new Error("main_head_missing");
    const blobs = await listAllRepositoryBlobs(env, task.repo, mainSha, { task });
    const srcBlobs = blobs.filter((b) => b.path.startsWith("src/") && b.path.endsWith(".mjs"));
    const feBlobs = blobs.filter((b) => b.path.startsWith("frontend/"));

    const [srcFiles, feFiles] = await Promise.all([
      Promise.all(srcBlobs.map((b) => readRepositoryFileContent(env, task.repo, mainSha, b.path, {}, { task }))),
      Promise.all(feBlobs.map((b) => readRepositoryFileContent(env, task.repo, mainSha, b.path, {}, { task }))),
    ]);

    const assetsJwt = feFiles.length ? await uploadAssets(accountId, workerName, token, feFiles) : null;
    const plainVars = [
      "PROVIDER", "AI_MODEL", "CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD",
      "CF_ACCOUNT_ID", "CF_WORKER_NAME", "GITHUB_APP_CALLBACK_URL",
    ].filter((name) => typeof env[name] === "string" && env[name]).map((name) => ({
      type: "plain_text", name, text: env[name],
    }));

    const metadata = {
      main_module: "src/index.mjs",
      compatibility_date: "2026-12-01",
      keep_bindings: ["secret_text"],
      bindings: [
        { type: "durable_object_namespace", name: "TASKS", class_name: "TaskRecord" },
        { type: "durable_object_namespace", name: "AUDIT", class_name: "AuditRecord" },
        { type: "service", name: "MY_GITHUB_MCP", service: "my-github-mcp" },
        { type: "assets", name: "ASSETS" },
        { type: "version_metadata", name: "CF_VERSION_METADATA" },
        ...plainVars,
      ],
      ...(assetsJwt ? { assets: { jwt: assetsJwt, config: { run_worker_first: ["/api/*"] } } } : {}),
    };

    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
    for (const file of srcFiles) {
      form.append(file.path, new Blob([file.content], { type: "application/javascript+module" }), file.path);
    }

    const putRes = await cfJson(
      "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/workers/scripts/" + workerName,
      token,
      { method: "PUT", body: form }
    );
    const deps = await cfJson(
      "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/workers/scripts/" + workerName + "/deployments",
      token
    ).catch(() => ({}));
    const versionId = deps?.result?.deployments?.[0]?.versions?.[0]?.version_id || putRes?.result?.id || "";

    const deployedPayload = { prNumber: task.pr?.number || null, mergeSha: task.mergeSha || null, commitSha: mainSha, versionId };
    const persisted = await persistTerminalAuditOrPartial({
      env, task,
      events: [{ type: "task.deployed", payload: deployedPayload }],
      patch: { deployRequestedAt: at, deployedAt: at, deployedVersionId: versionId, deployCommitSha: mainSha },
      sideEffect: "deploy", completeOp: "deploy.cloudflare.completed", partialOp: "deploy.cloudflare.audit_partial",
      partialMessage: "部署已完成但终态审计写入失败，任务已标记 partial 待恢复。",
      responseFields: { versionId },
    });
    if (!persisted.ok) return persisted.response;
    return json({
      taskId: task.taskId,
      deployed: true,
      deployRequested: true,
      deployedAt: at,
      versionId,
      commitSha: mainSha,
      mergeSha: task.mergeSha,
      message: "部署成功！新 Version ID：" + versionId,
    });
  } catch (error) {
    const safeError = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    await auditFor(env, task).write(buildEventEnvelope(task, "task.deploy.failed", { error: safeError })).catch(() => {});
    return json({ error: "deploy_failed", message: "部署失败：" + safeError }, 502);
  }
}

export async function deployRuntimeManual(request, env, user) {
  const body = await readJson(request).catch(() => ({}));
  const repo = typeof body?.repo === "string" ? body.repo.trim() : "";
  if (!repo) return json({ error: "repo_required" }, 400);
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: "runtime:deploy" };
  if (!authorize(user, "task:approve", resource).allowed) {
    return json({ error: "policy_denied" }, 403);
  }
  const token = env.CLOUDFLARE_API_TOKEN;
  if (typeof token !== "string" || !token) {
    return json({
      deployed: false,
      error: "cloudflare_token_missing",
      message: "未配置 CLOUDFLARE_API_TOKEN，无法执行线上部署。",
    }, 409);
  }
  const accountId = String(env.CF_ACCOUNT_ID || "09ed899db903b3657d82a62425f6afec");
  const workerName = String(env.CF_WORKER_NAME || "openmanus-v2");
  const at = new Date().toISOString();
  try {
    const main = await getBranch(env, repo, "main", { user });
    const mainSha = main?.commit?.sha;
    if (typeof mainSha !== "string" || !mainSha) throw new Error("main_head_missing");
    const blobs = await listAllRepositoryBlobs(env, repo, mainSha, { user });
    const srcBlobs = blobs.filter((b) => b.path.startsWith("src/") && b.path.endsWith(".mjs"));
    const feBlobs = blobs.filter((b) => b.path.startsWith("frontend/"));
    const [srcFiles, feFiles] = await Promise.all([
      Promise.all(srcBlobs.map((b) => readRepositoryFileContent(env, repo, mainSha, b.path, {}, { user }))),
      Promise.all(feBlobs.map((b) => readRepositoryFileContent(env, repo, mainSha, b.path, {}, { user }))),
    ]);
    const assetsJwt = feFiles.length ? await uploadAssets(accountId, workerName, token, feFiles) : null;
    const plainVars = [
      "PROVIDER", "AI_MODEL", "CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD",
      "CF_ACCOUNT_ID", "CF_WORKER_NAME", "GITHUB_APP_CALLBACK_URL",
    ].filter((name) => typeof env[name] === "string" && env[name]).map((name) => ({
      type: "plain_text", name, text: env[name],
    }));
    const metadata = {
      main_module: "src/index.mjs",
      compatibility_date: "2026-12-01",
      keep_bindings: ["secret_text"],
      bindings: [
        { type: "durable_object_namespace", name: "TASKS", class_name: "TaskRecord" },
        { type: "durable_object_namespace", name: "AUDIT", class_name: "AuditRecord" },
        { type: "service", name: "MY_GITHUB_MCP", service: "my-github-mcp" },
        { type: "assets", name: "ASSETS" },
        { type: "version_metadata", name: "CF_VERSION_METADATA" },
        ...plainVars,
      ],
      ...(assetsJwt ? { assets: { jwt: assetsJwt, config: { run_worker_first: ["/api/*"] } } } : {}),
    };
    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
    for (const file of srcFiles) {
      form.append(file.path, new Blob([file.content], { type: "application/javascript+module" }), file.path);
    }
    const putRes = await cfJson(
      "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/workers/scripts/" + workerName,
      token,
      { method: "PUT", body: form }
    );
    const deps = await cfJson(
      "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/workers/scripts/" + workerName + "/deployments",
      token
    ).catch(() => ({}));
    const versionId = deps?.result?.deployments?.[0]?.versions?.[0]?.version_id || putRes?.result?.id || "";
    return json({ deployed: true, workerName, versionId, commitSha: mainSha, deployedAt: at, repo });
  } catch (error) {
    const safeError = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    return json({ deployed: false, error: "deploy_failed", message: safeError }, 502);
  }
}
