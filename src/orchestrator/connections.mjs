import { getTokenPermissions } from "../tools/github.mjs";
import { readUserSettings, writeUserSettings } from "./settings.mjs";
import { evaluatePolicy } from "../policy/index.mjs";
import { auditFor } from "../audit/index.mjs";
import { json, readJson } from "../shared/http.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";

function allowed(user, capability, resourceId) {
  return evaluatePolicy({
    principal: { tenantId: user.userId, userId: user.userId, actorId: user.actorId, capabilitySet: [capability], resourceScope: { tenantId: user.userId, projectId: "__connections__", resourceId } },
    capability,
    resource: { tenantId: user.userId, projectId: "__connections__", resourceId },
  }).allowed;
}

function errorText(error, env) {
  return redactAllSecrets(error instanceof Error ? error.message : String(error), env).slice(0, 240);
}

async function auditRepositoryChange(env, user, type, repo) {
  const task = { userId: user.userId, repo: "__connections__", taskId: "repositories", correlationId: crypto.randomUUID() };
  await auditFor(env, task).write({
    eventId: crypto.randomUUID(), type, occurredAt: new Date().toISOString(),
    tenantId: user.userId, taskId: task.taskId, correlationId: task.correlationId, schemaVersion: "v1",
    payload: { repo },
  });
}

// GitHub role metadata is a read-back, not proof of a successful write operation.
async function githubStatus(env, settings) {
  if (!env.MY_GITHUB_MCP || !env.MCP_DISPATCH_TOKEN) {
    return { status: "needs_setup", configured: false, bindingName: "MCP_DISPATCH_TOKEN", bindingLength: 0, repositories: settings.authorizedRepos || [] };
  }
  try {
    const repo = (settings.authorizedRepos || [])[0];
    const result = await getTokenPermissions(env, repo || undefined);
    const permissions = result?.repository?.permissions || {};
    if (!repo) return {
      status: "needs_setup", configured: true, bindingName: "MCP_DISPATCH_TOKEN", bindingLength: env.MCP_DISPATCH_TOKEN.length,
      account: result?.identity?.login || null, repositoryPermission: null,
      repositories: [], error: "repository_authorization_required",
    };
    if (!permissions.push && !permissions.admin) return {
      status: "error", configured: true, bindingName: "MCP_DISPATCH_TOKEN", bindingLength: env.MCP_DISPATCH_TOKEN.length,
      account: result?.identity?.login || null,
      repositoryPermission: { admin: Boolean(permissions.admin), push: Boolean(permissions.push), pull: Boolean(permissions.pull) },
      repositories: settings.authorizedRepos || [], checkedRepository: repo,
      error: "repository_write_permission_required",
    };
    return {
      status: "connected",
      configured: true,
      bindingName: "MCP_DISPATCH_TOKEN",
      bindingLength: env.MCP_DISPATCH_TOKEN.length,
      account: result?.identity?.login || null,
      repositoryPermission: { admin: Boolean(permissions.admin), push: Boolean(permissions.push), pull: Boolean(permissions.pull) },
      writePermissionVerification: result?.write_permission_verification || "not_individually_verified_by_read_only_probe",
      repositories: settings.authorizedRepos || [],
      checkedRepository: repo,
    };
  } catch (error) {
    return { status: "error", configured: true, bindingName: "MCP_DISPATCH_TOKEN", bindingLength: env.MCP_DISPATCH_TOKEN.length, repositories: settings.authorizedRepos || [], error: errorText(error, env) };
  }
}

async function cloudflareStatus(env) {
  const workerName = String(env.CF_WORKER_NAME || "openmanus-v2");
  const accountId = String(env.CF_ACCOUNT_ID || "09ed899db903b3657d82a62425f6afec");
  const configured = typeof env.CLOUDFLARE_API_TOKEN === "string" && Boolean(env.CLOUDFLARE_API_TOKEN);
  const base = { workerName, accountId: accountId || null, bindingName: "CLOUDFLARE_API_TOKEN", bindingLength: configured ? env.CLOUDFLARE_API_TOKEN.length : 0, configured, versionId: env.CF_VERSION_METADATA?.id || null };
  if (!configured || !accountId) return { ...base, status: "needs_setup", deployment: null };
  try {
    const url = "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(accountId) + "/workers/scripts/" + encodeURIComponent(workerName) + "/deployments?per_page=1";
    const response = await fetch(url, { headers: { Authorization: "Bearer " + env.CLOUDFLARE_API_TOKEN } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) {
      const detail = Array.isArray(data?.errors) ? data.errors.map((x) => x.message || x.code).join("; ") : "cloudflare_http_" + response.status;
      throw new Error(detail);
    }
    const latest = data?.result?.deployments?.[0] || null;
    const versionId = latest?.versions?.[0]?.version_id || base.versionId;
    return { ...base, status: "connected", deploymentWriteVerification: "not_individually_verified_by_read_only_probe", versionId: versionId || null, deployment: latest ? { id: latest.id, createdOn: latest.created_on, versionId: versionId || null } : null };
  } catch (error) {
    return { ...base, status: "error", error: errorText(error, env), deployment: null };
  }
}

export async function getConnections(env, user) {
  if (!allowed(user, "task:read", "status")) return json({ error: "policy_denied" }, 403);
  const settings = await readUserSettings(env, user.userId);
  const [github, cloudflare] = await Promise.all([githubStatus(env, settings), cloudflareStatus(env)]);
  return json({ github, cloudflare, checkedAt: new Date().toISOString() });
}

export async function testConnections(env, user) {
  if (!allowed(user, "task:read", "test")) return json({ error: "policy_denied" }, 403);
  return getConnections(env, user);
}

export async function addAuthorizedRepository(request, env, user) {
  if (!allowed(user, "task:advance", "repositories")) return json({ error: "policy_denied" }, 403);
  const body = await readJson(request);
  const repo = typeof body.repo === "string" ? body.repo.trim() : "";
  if (!/^tianxin1300\/[A-Za-z0-9_.-]+$/.test(repo)) return json({ error: "invalid_repository" }, 400);
  try {
    const result = await getTokenPermissions(env, repo);
    const permissions = result?.repository?.permissions || {};
    if (!permissions.push && !permissions.admin) return json({ error: "repository_write_permission_required" }, 403);
    const settings = await readUserSettings(env, user.userId);
    const repositories = [...new Set([...(settings.authorizedRepos || []), repo])].slice(0, 100);
    try { await auditRepositoryChange(env, user, "github.repository.authorized", repo); }
    catch { return json({ error: "audit_unavailable" }, 503); }
    const saved = await writeUserSettings(env, user.userId, { authorizedRepos: repositories });
    if (!saved.ok) return json({ error: saved.error }, saved.status || 400);
    return json({ added: true, repo, allowedRepos: saved.settings.authorizedRepos, account: result?.identity?.login || null, writePermissionVerification: result?.write_permission_verification || "not_individually_verified_by_read_only_probe" });
  } catch (error) {
    return json({ error: "github_repository_check_failed", message: errorText(error, env) }, 502);
  }
}

export async function removeAuthorizedRepository(url, env, user) {
  if (!allowed(user, "task:advance", "repositories")) return json({ error: "policy_denied" }, 403);
  const repo = String(url.searchParams.get("repo") || "").trim();
  if (!/^tianxin1300\/[A-Za-z0-9_.-]+$/.test(repo)) return json({ error: "invalid_repository" }, 400);
  const settings = await readUserSettings(env, user.userId);
  const repositories = (settings.authorizedRepos || []).filter((item) => item !== repo);
  const activeRepo = settings.activeRepo === repo ? (repositories[0] || "") : settings.activeRepo;
  try { await auditRepositoryChange(env, user, "github.repository.revoked", repo); }
  catch { return json({ error: "audit_unavailable" }, 503); }
  const saved = await writeUserSettings(env, user.userId, { authorizedRepos: repositories, activeRepo });
  if (!saved.ok) return json({ error: saved.error }, saved.status || 400);
  return json({ removed: true, repo, allowedRepos: saved.settings.authorizedRepos });
}
