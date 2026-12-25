import { evaluatePolicy } from "../policy/index.mjs";
import { authenticate } from "../identity/access.mjs";
import { auditFor } from "../audit/index.mjs";
import { json, readJson } from "../shared/http.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { logInstallationValidationFailed, writeInstallationStage } from "./github-app-audit.mjs";
import { privateKeyBytes } from "./github-app-crypto.mjs";
const API = "https://api.github.com";
const API_VERSION = "2022-11-28";
const STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_MARGIN_MS = 60 * 1000;
const INSTALLATION_ACCESS_TTL_MS = 5 * 60 * 1000;
const tokenCache = new Map();
const installationAccessCache = new WeakMap();
function installationCache(env) {
  const binding = env?.CONNECTIONS;
  if (!binding || (typeof binding !== "object" && typeof binding !== "function")) return null;
  let cache = installationAccessCache.get(binding);
  if (!cache) { cache = new Map(); installationAccessCache.set(binding, cache); }
  return cache;
}
export function clearGithubAppAccessCache(userId, env) {
  const cache = installationCache(env);
  if (!cache) return;
  if (!userId) { cache.clear(); return; }
  const prefix = appConfig(env).appId + ":" + String(userId) + ":";
  for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
}
function invalidateInstallationAccessCache(userId, env) { clearGithubAppAccessCache(userId, env); }
function validCallbackUrl(raw) {
  try { const u = new URL(String(raw || "").trim()); return u.protocol === "https:" && u.pathname === "/api/github/app/callback" && !u.search && !u.hash ? u.toString() : ""; } catch { return ""; }
}
function appConfig(env) {
  const config = {
    appId: String(env.GITHUB_APP_ID || "").trim(),
    clientId: String(env.GITHUB_APP_CLIENT_ID || "").trim(),
    clientSecret: String(env.GITHUB_APP_CLIENT_SECRET || ""),
    privateKey: String(env.GITHUB_APP_PRIVATE_KEY || ""),
    slug: String(env.GITHUB_APP_SLUG || "").trim(),
    callbackUrl: validCallbackUrl(env.GITHUB_APP_CALLBACK_URL),
  };
  const missing = [];
  if (!/^\d+$/.test(config.appId)) missing.push("GITHUB_APP_ID");
  if (!config.clientId) missing.push("GITHUB_APP_CLIENT_ID");
  if (!config.clientSecret.trim()) missing.push("GITHUB_APP_CLIENT_SECRET");
  if (!config.privateKey.trim()) missing.push("GITHUB_APP_PRIVATE_KEY");
  if (!/^[a-z0-9-]{1,100}$/.test(config.slug)) missing.push("GITHUB_APP_SLUG");
  if (!config.callbackUrl) missing.push("GITHUB_APP_CALLBACK_URL");
  return { ...config, missing, ok: missing.length === 0 };
}

const base64url = (bytes) => {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
};
async function appJwt(env) {
  const config = appConfig(env);
  if (!config.ok) throw new Error("github_app_not_configured:" + config.missing.join(","));
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64url(new TextEncoder().encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: config.appId })));
  const input = header + "." + payload;
  const key = await crypto.subtle.importKey("pkcs8", privateKeyBytes(config.privateKey), {
    name: "RSASSA-PKCS1-v1_5", hash: "SHA-256",
  }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input));
  return input + "." + base64url(signature);
}
async function githubRequest(path, token, options = {}, env = {}) {
  const fetcher = typeof env.GITHUB_APP_FETCH === "function" ? env.GITHUB_APP_FETCH : fetch;
  const response = await fetcher(API + path, {
    method: options.method || "GET",
    redirect: "manual",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token,
      "X-GitHub-Api-Version": API_VERSION,
      "User-Agent": "openmanus-v2-github-app",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error("github_api_redirect_rejected_http_" + response.status);
  }
  const raw = await response.text();
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: "GitHub returned a non-JSON response" }; }
  if (!response.ok) {
    const error = new Error("github_api_http_" + response.status + ": " + String(data.message || "request rejected").slice(0, 180));
    error.status = response.status;
    throw error;
  }
  return data;
}
function safeError(error, env) {
  const message = error instanceof Error ? error.message : String(error);
  return redactAllSecrets(message, env).slice(0, 240);
}
function connectionStub(env, userId) {
  return env.CONNECTIONS.get(env.CONNECTIONS.idFromName("user:" + userId));
}
async function stateObjectId(state) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));
  const hash = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
  return "oauth:" + hash;
}
async function putPendingState(env, state, pending) {
  const stub = env.CONNECTIONS.get(env.CONNECTIONS.idFromName(await stateObjectId(state)));
  const response = await stub.fetch("https://connection.internal/state/put", {
    method: "POST", body: JSON.stringify(pending),
  });
  if (!response.ok) throw new Error("oauth_state_storage_failed");
}
async function consumePendingState(env, state) {
  const stub = env.CONNECTIONS.get(env.CONNECTIONS.idFromName(await stateObjectId(state)));
  const response = await stub.fetch("https://connection.internal/state/consume", { method: "POST" });
  if (!response.ok) throw new Error("oauth_state_storage_failed");
  return response.json();
}
async function readConnection(env, userId) {
  const response = await connectionStub(env, userId).fetch("https://connection.internal/connection/read");
  if (!response.ok) throw new Error("github_app_connection_storage_failed");
  return response.json();
}
async function writeConnection(env, userId, record) {
  const response = await connectionStub(env, userId).fetch("https://connection.internal/connection/write", {
    method: "POST", body: JSON.stringify(record),
  });
  if (!response.ok) throw new Error("github_app_connection_storage_failed");
  invalidateInstallationAccessCache(userId, env);
}
async function deleteConnection(env, userId) {
  const response = await connectionStub(env, userId).fetch("https://connection.internal/connection/delete", { method: "DELETE" });
  if (!response.ok) throw new Error("github_app_connection_storage_failed");
  invalidateInstallationAccessCache(userId, env);
}
function permitted(user, capability, resourceId) {
  if (user?.actorType !== "user" || user?.authnMethod !== "cloudflare-access") return false;
  return evaluatePolicy({
    principal: {
      tenantId: user.userId, userId: user.userId, actorId: user.actorId,
      capabilitySet: [capability],
      resourceScope: { tenantId: user.userId, projectId: "__connections__", resourceId },
    },
    capability,
    resource: { tenantId: user.userId, projectId: "__connections__", resourceId },
  }).allowed;
}
async function writeAudit(env, user, type, payload = {}) {
  const task = { userId: user.userId, repo: "__connections__", taskId: "github-app-installation" };
  await auditFor(env, task).write({ eventId: crypto.randomUUID(), type, occurredAt: new Date().toISOString(), tenantId: user.userId, taskId: task.taskId, correlationId: crypto.randomUUID(), schemaVersion: "v1", payload });
}
async function installationToken(env, installationId) {
  const config = appConfig(env);
  if (!config.ok) throw new Error("github_app_not_configured");
  const key = config.appId + ":" + installationId;
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + TOKEN_MARGIN_MS) return cached.token;
  if (cached?.pending) return cached.pending;
  const pending = (async () => {
    const jwt = await appJwt(env);
    const created = await githubRequest("/app/installations/" + encodeURIComponent(installationId) + "/access_tokens", jwt, { method: "POST" }, env);
    const token = String(created.token || "");
    const expiresAt = Date.parse(String(created.expires_at || ""));
    if (!token || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error("github_installation_token_invalid");
    tokenCache.set(key, { token, expiresAt, permissions: created.permissions || {} });
    return token;
  })();
  tokenCache.set(key, { pending, expiresAt: 0 });
  try { return await pending; }
  catch (error) {
    if (tokenCache.get(key)?.pending === pending) tokenCache.delete(key);
    throw error;
  }
}
async function listInstallationRepositories(env, token) {
  const repositories = [];
  for (let page = 1; page <= 100; page += 1) {
    const data = await githubRequest("/installation/repositories?per_page=100&page=" + page, token, {}, env);
    const rows = Array.isArray(data.repositories) ? data.repositories : [];
    repositories.push(...rows);
    if (rows.length < 100 || repositories.length >= Number(data.total_count || 0)) break;
    if (page === 100) throw new Error("github_installation_repository_pagination_incomplete");
  }
  return repositories.map((repo) => ({
    id: String(repo.id || ""),
    fullName: String(repo.full_name || ""),
    name: String(repo.name || ""),
    owner: String(repo.owner?.login || ""),
    private: Boolean(repo.private),
    defaultBranch: String(repo.default_branch || "main"),
    htmlUrl: String(repo.html_url || ""),
  })).filter((repo) => /^\d+$/.test(repo.id) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.fullName));
}
async function listInstallationRepositoriesWithRefresh(env, installationId, token) {
  try { return { repositories: await listInstallationRepositories(env, token), token }; }
  catch (error) {
    if (error?.status !== 401) throw error;
    tokenCache.delete(appConfig(env).appId + ":" + installationId);
    const refreshedToken = await installationToken(env, installationId);
    return { repositories: await listInstallationRepositories(env, refreshedToken), token: refreshedToken };
  }
}
async function refreshLiveConnection(env, userId, record) {
  let stage = "installation_identity";
  try {
    const jwt = await appJwt(env);
    const installation = await githubRequest("/app/installations/" + encodeURIComponent(record.installationId), jwt, {}, env);
    const account = installation.account || {}, config = appConfig(env);
    if (String(installation.app_id || config.appId) !== config.appId || installation.suspended_at ||
        String(account.id || "") !== String(record.accountId) ||
        String(account.login || "").toLowerCase() !== String(record.accountLogin || "").toLowerCase()) {
      const error = new Error("github_installation_inactive_or_account_mismatch");
      error.status = 403;
      throw error;
    }
    await writeInstallationStage(env, userId, stage, { installationId: record.installationId });
    stage = "installation_token";
    const token = await installationToken(env, record.installationId);
    await writeInstallationStage(env, userId, stage, { installationId: record.installationId });
    stage = "authorized_repository_list";
    const refreshed = await listInstallationRepositoriesWithRefresh(env, record.installationId, token);
    const repositories = refreshed.repositories;
    await writeInstallationStage(env, userId, stage, { installationId: record.installationId, repositoryCount: repositories.length });
    const liveIds = repositories.map((repo) => repo.id), liveSet = new Set(liveIds);
    const selected = record.selectionInitialized === true
      ? (record.selectedRepositoryIds || []).map(String).filter((id) => liveSet.has(id)) : [...liveIds];
    const previous = (record.authorizedRepositoryIds || []).map(String);
    const added = liveIds.filter((id) => !previous.includes(id)), removed = previous.filter((id) => !liveSet.has(id));
    const permissions = installation.permissions || {};
    const changed = added.length > 0 || removed.length > 0 || selected.length !== (record.selectedRepositoryIds || []).length ||
      JSON.stringify(record.permissions || {}) !== JSON.stringify(permissions);
    const next = { ...record, permissions, authorizedRepositoryIds: liveIds, selectedRepositoryIds: selected,
      selectionInitialized: true, lastVerifiedAt: new Date().toISOString() };
    if (changed) {
      await writeAudit(env, { userId }, "github.app.repository_scope.refreshed", {
        installationId: record.installationId, addedRepositoryIds: added, removedRepositoryIds: removed,
      });
      await writeConnection(env, userId, next);
    }
    await writeInstallationStage(env, userId, "repository_scope_refresh", { installationId: record.installationId, repositoryCount: repositories.length });
    return { record: next, token: refreshed.token, repositories };
  } catch (error) {
    await writeInstallationStage(env, userId, stage, { outcome: "failure", error, installationId: record.installationId }).catch(() => {});
    throw error;
  }
}
export async function verifyGitHubAppCredentials(env, user) {
  if (!permitted(user, "task:read", "github-app-self-check")) return json({ error: "policy_denied" }, 403);
  const config = appConfig(env);
  if (!config.ok) return json({ ok: false, status: "needs_setup", missingBindings: config.missing }, 503);
  try {
    const identity = await githubRequest("/app", await appJwt(env), {}, env);
    const valid = String(identity.id || "") === config.appId && String(identity.client_id || "") === config.clientId && String(identity.slug || "") === config.slug;
    await writeAudit(env, user, "github.app.credentials.self_check", { githubStatus: 200, valid });
    return json({ ok: valid, githubStatus: 200, app: { id: String(identity.id || ""), slug: String(identity.slug || "") } }, valid ? 200 : 502);
  } catch (error) {
    await writeAudit(env, user, "github.app.credentials.self_check_failed", { githubStatus: error.status || null, reason: safeError(error, env) });
    return json({ ok: false, githubStatus: error.status || null, error: safeError(error, env) }, error.status || 502);
  }
}
export async function getGitHubAppStatus(env, user) {
  if (!permitted(user, "task:read", "github-app-status")) return json({ error: "policy_denied" }, 403);
  const config = appConfig(env);
  if (!config.ok) return json({
    status: "needs_setup", appConfigured: false, missingBindings: config.missing,
    account: null, repositories: [], selectedRepositoryIds: [],
  });
  try {
    const record = await readConnection(env, user.userId);
    if (!record) return json({
      status: "not_connected", appConfigured: true, account: null,
      repositories: [], selectedRepositoryIds: [],
    });
    const live = await refreshLiveConnection(env, user.userId, record);
    const selected = new Set(live.record.selectedRepositoryIds);
    return json({
      status: "connected", appConfigured: true,
      account: { login: live.record.accountLogin, id: live.record.accountId },
      installationId: live.record.installationId,
      installationSettingsUrl: "https://github.com/settings/installations/" + encodeURIComponent(live.record.installationId),
      repositories: live.repositories.map((repo) => ({ ...repo, selected: selected.has(repo.id) })),
      selectedRepositoryIds: [...selected],
      permissions: live.record.permissions || {},
      lastVerifiedAt: live.record.lastVerifiedAt,
    });
  } catch (error) {
    return json({ status: "error", appConfigured: true, error: safeError(error, env), repositories: [] }, error.status || 503);
  }
}
export async function startGitHubAppConnection(request, env, user) {
  if (!permitted(user, "task:advance", "github-app-connect")) return json({ error: "policy_denied" }, 403);
  const config = appConfig(env);
  if (!config.ok) return json({ error: "github_app_not_configured", missingBindings: config.missing }, 503);
  const state = [...crypto.getRandomValues(new Uint8Array(32))].map((value) => value.toString(16).padStart(2, "0")).join("");
  const callbackUrl = config.callbackUrl;
  try {
    await writeAudit(env, user, "github.app.connection.started", { callbackUrl });
    await putPendingState(env, state, {
      userId: user.userId, callbackUrl, phase: "installation", createdAt: Date.now(), expiresAt: Date.now() + STATE_TTL_MS,
    });
    const authorize = new URL("https://github.com/apps/" + encodeURIComponent(config.slug) + "/installations/new");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("redirect_url", callbackUrl);
    authorize.searchParams.set("redirect_uri", callbackUrl);
    return json({ authorizeUrl: authorize.toString(), expiresIn: STATE_TTL_MS / 1000 });
  } catch (error) {
    return json({ error: "github_app_connect_start_failed", message: safeError(error, env) }, 503);
  }
}
function callbackRedirect(url, status, code = 302) {
  const safe = ["connected", "updated", "denied", "error"].includes(status) ? status : "error";
  return Response.redirect(new URL("/?github_app=" + safe, url.origin).toString(), code);
}
export async function handleGitHubAppCallback(request, env) {
  const url = new URL(request.url);
  if (url.searchParams.get("setup_action") === "update") return callbackRedirect(url, "updated");
  const state = String(url.searchParams.get("state") || "");
  const code = String(url.searchParams.get("code") || "");
  const hasError = Boolean(url.searchParams.get("error"));
  const requestedInstallationId = String(url.searchParams.get("installation_id") || "");
  const config = appConfig(env);
  if (!/^[a-f0-9]{64}$/.test(state)) return callbackRedirect(url, hasError ? "denied" : "error");
  let pending;
  try { pending = await consumePendingState(env, state); } catch { return callbackRedirect(url, "error"); }
  if (!pending?.userId || pending.expiresAt <= Date.now()) return callbackRedirect(url, hasError ? "denied" : "error");
  let auditStage = "callback_state_validated", auditInstallationId = requestedInstallationId || String(pending.installationId || "");
  await writeInstallationStage(env, pending.userId, auditStage, { installationId: auditInstallationId });
  if (hasError) {
    try { await writeAudit(env, { userId: pending.userId }, "github.app.connection.denied", { reason: "user_declined" }); } catch {}
    return callbackRedirect(url, "denied");
  }
  if (!config.ok) return callbackRedirect(url, "error");
  if (pending.phase === "installation") {
    if (!/^\d+$/.test(requestedInstallationId)) return callbackRedirect(url, "error");
    await writeInstallationStage(env, pending.userId, "installation_selection_received", { installationId: requestedInstallationId });
    const nextState = [...crypto.getRandomValues(new Uint8Array(32))].map((value) => value.toString(16).padStart(2, "0")).join("");
    const codeVerifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier)));
    await putPendingState(env, nextState, {
      userId: pending.userId, callbackUrl: config.callbackUrl, phase: "oauth",
      installationId: requestedInstallationId, codeVerifier, createdAt: Date.now(), expiresAt: Date.now() + STATE_TTL_MS,
    });
    const authorize = new URL("https://github.com/login/oauth/authorize");
    authorize.searchParams.set("client_id", config.clientId);
    authorize.searchParams.set("redirect_uri", config.callbackUrl);
    authorize.searchParams.set("state", nextState);
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("allow_signup", "false");
    return Response.redirect(authorize.toString(), 302);
  }
  if (pending.phase !== "oauth" || !code || !/^\d+$/.test(String(pending.installationId || ""))) return callbackRedirect(url, "error");
  try {
    const receivedCallback = url.origin + url.pathname;
    if (pending.callbackUrl !== config.callbackUrl || receivedCallback !== config.callbackUrl) throw new Error("github_callback_url_mismatch");
    auditStage = "app_identity";
    const appIdentity = await githubRequest("/app", await appJwt(env), {}, env);
    if (String(appIdentity.id || "") !== config.appId || String(appIdentity.client_id || "") !== config.clientId || String(appIdentity.slug || "") !== config.slug) throw new Error("github_app_identity_mismatch");
    await writeInstallationStage(env, pending.userId, auditStage, { installationId: auditInstallationId });
    let installationId = String(pending.installationId);
    let githubUserId = "";
    let githubUserLogin = "";
    if (code) {
      const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "openmanus-v2-github-app" },
        body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, code, code_verifier: pending.codeVerifier, redirect_uri: pending.callbackUrl }),
      });
      const oauth = await tokenResponse.json().catch(() => ({}));
      if (!tokenResponse.ok || !oauth.access_token) throw new Error("github_oauth_code_exchange_failed");
      auditStage = "oauth_user_identity";
      const userToken = String(oauth.access_token);
      const githubUser = await githubRequest("/user", userToken, {}, env);
      githubUserId = String(githubUser.id || "");
      githubUserLogin = String(githubUser.login || "");
      if (!githubUserId || !githubUserLogin) throw new Error("github_user_identity_missing");
      await writeInstallationStage(env, pending.userId, auditStage, { installationId: auditInstallationId });
      auditStage = "installation_discovery";
      const installations = [];
      for (let page = 1; page <= 5; page += 1) {
        const data = await githubRequest("/user/installations?per_page=100&page=" + page, userToken, {}, env);
        const rows = Array.isArray(data.installations) ? data.installations : [];
        installations.push(...rows.filter((item) => String(item.app_id) === config.appId));
        if (rows.length < 100) break;
      }
      if (installationId) {
        if (!installations.some((item) => String(item.id) === installationId)) throw new Error("github_installation_not_accessible_to_user");
      } else if (installations.length === 1) {
        installationId = String(installations[0].id);
      } else if (installations.length === 0) {
        throw new Error("github_app_installation_not_found_add_repository_and_retry");
      } else {
        throw new Error("multiple_github_app_installations_require_selection");
      }
    }
    if (! /^\d+$/.test(installationId)) throw new Error("github_installation_id_missing");
    auditInstallationId = installationId;
    await writeInstallationStage(env, pending.userId, auditStage, { installationId });
    auditStage = "installation_identity";
    const jwt = await appJwt(env);
    const installation = await githubRequest("/app/installations/" + encodeURIComponent(installationId), jwt, {}, env);
    const account = installation.account || {};
    if (String(installation.app_id || "") !== config.appId || installation.suspended_at ||
        ! /^\d+$/.test(String(account.id || "")) || !account.login) throw new Error("github_installation_invalid");
    await writeInstallationStage(env, pending.userId, auditStage, { installationId });
    auditStage = "installation_token";
    const token = await installationToken(env, installationId);
    await writeInstallationStage(env, pending.userId, auditStage, { installationId });
    auditStage = "authorized_repository_list";
    const repositories = await listInstallationRepositories(env, token);
    await writeInstallationStage(env, pending.userId, auditStage, { installationId, repositoryCount: repositories.length });
    if (!repositories.length) throw new Error("github_installation_has_no_repositories");
    const userId = pending.userId;
    const previous = await readConnection(env, userId);
    const liveIds = repositories.map((repo) => repo.id);
    const liveSet = new Set(liveIds);
    const selected = previous?.selectionInitialized === true
      ? (previous.selectedRepositoryIds || []).map(String).filter((id) => liveSet.has(id))
      : [...liveIds];
    const record = {
      version: 1, userId, installationId, accountId: String(account.id), accountLogin: String(account.login),
      githubUserId, githubUserLogin, authorizedRepositoryIds: liveIds,
      selectedRepositoryIds: [...new Set(selected)], selectionInitialized: true,
      permissions: installation.permissions || {},
      connectedAt: previous?.connectedAt || new Date().toISOString(), updatedAt: new Date().toISOString(),
      lastVerifiedAt: new Date().toISOString(),
    };
    const auditUser = { userId };
    await writeAudit(env, auditUser, "github.app.connection.completed", {
      installationId, accountLogin: record.accountLogin, repositoryCount: liveIds.length,
      selectedRepositoryIds: record.selectedRepositoryIds,
    });
    await writeConnection(env, userId, record);
    await writeInstallationStage(env, userId, "connection_persisted", { installationId, repositoryCount: liveIds.length });
    return callbackRedirect(url, "connected", 303);
  } catch (error) {
    await writeInstallationStage(env, pending.userId, auditStage, { outcome: "failure", error, installationId: auditInstallationId }).catch(() => {});
    try { await writeAudit(env, { userId: pending.userId }, "github.app.connection.failed", { reason: safeError(error, env) }); } catch {}
    return callbackRedirect(url, "error");
  }
}
export async function updateGitHubAppRepositories(request, env, user) {
  if (!permitted(user, "task:advance", "github-app-repositories")) return json({ error: "policy_denied" }, 403);
  let body;
  try { body = await readJson(request); } catch { return json({ error: "invalid_json" }, 400); }
  const ids = body.selectedRepositoryIds;
  if (!Array.isArray(ids) || ids.length > 10000 || ids.some((id) => ! /^\d+$/.test(String(id))) ||
      new Set(ids.map(String)).size !== ids.length) return json({ error: "invalid_repository_selection" }, 400);
  try {
    const record = await readConnection(env, user.userId);
    if (!record) return json({ error: "github_app_not_connected" }, 403);
    const live = await refreshLiveConnection(env, user.userId, record);
    const available = new Set(live.repositories.map((repo) => repo.id));
    if (ids.some((id) => !available.has(String(id)))) return json({ error: "repository_outside_live_installation_scope" }, 403);
    const next = { ...live.record, selectedRepositoryIds: ids.map(String), selectionInitialized: true, updatedAt: new Date().toISOString() };
    await writeAudit(env, user, "github.app.repository_selection.updated", {
      installationId: next.installationId, selectedRepositoryIds: next.selectedRepositoryIds,
    });
    await writeConnection(env, user.userId, next);
    return json({ ok: true, selectedRepositoryIds: next.selectedRepositoryIds });
  } catch (error) {
    return json({ error: "github_app_repository_selection_failed", message: safeError(error, env) }, error.status || 503);
  }
}
export async function disconnectGitHubApp(env, user) {
  if (!permitted(user, "task:advance", "github-app-disconnect")) return json({ error: "policy_denied" }, 403);
  try {
    const record = await readConnection(env, user.userId);
    if (!record) return json({ disconnected: false, scope: "local_v2_binding_only" });
    await writeAudit(env, user, "github.app.connection.unbound", {
      installationId: record.installationId, accountLogin: record.accountLogin,
    });
    await deleteConnection(env, user.userId);
    tokenCache.delete(appConfig(env).appId + ":" + record.installationId);
    return json({ disconnected: true, scope: "local_v2_binding_only", githubInstallationUninstalled: false });
  } catch (error) {
    return json({ error: "github_app_disconnect_failed", message: safeError(error, env) }, 503);
  }
}
export async function githubAppAccessForTask(env, task, repositoryFullName) {
  if (!task || typeof task.userId !== "string" || !task.userId.trim()) {
    return { ok: false, status: 403, reason: "task_owner_missing", message: "任务缺少负责人信息，已停止访问 GitHub。" };
  }
  return githubAppAccess(env, { userId: task.userId }, repositoryFullName);
}
export async function githubAppAccess(env, user, repositoryFullName) {
  if (user?.actorType && user.actorType !== "user") return { ok: false, status: 403, reason: "human_user_required", message: "只有已登录用户可以使用 GitHub App 仓库授权。" };
  const config = appConfig(env);
  const repoKey = String(repositoryFullName || "").toLowerCase();
  const cacheKey = config.appId + ":" + String(user?.userId || "") + ":" + repoKey;
  const cache = installationCache(env);
  const cached = cache?.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && cached.tokenExpiresAt > Date.now() + TOKEN_MARGIN_MS) return cached.value;
  if (cached) cache.delete(cacheKey);
  let record = null, stage = "connection_lookup";
  try {
    record = await readConnection(env, user.userId);
    if (!record) {
      await writeInstallationStage(env, user.userId, stage, { outcome: "failure", failureCode: "github_app_not_connected", repositoryFullName });
      return { ok: false, status: 403, reason: "github_app_not_connected", message: "尚未连接 GitHub App，请先完成 GitHub 授权。" };
    }
    stage = "repository_authorization";
    const live = await refreshLiveConnection(env, user.userId, record);
    const repo = live.repositories.find((item) => item.fullName.toLowerCase() === String(repositoryFullName || "").toLowerCase());
    if (!repo) {
      await writeInstallationStage(env, user.userId, stage, { outcome: "failure", failureCode: "repository_not_in_live_installation_scope", installationId: record.installationId, repositoryFullName, repositoryInAuthorizedList: false, repositorySelected: false, repositoryCount: live.repositories.length });
      return { ok: false, status: 403, reason: "repository_not_in_live_installation_scope", message: "当前 GitHub App 安装未授予该仓库访问权限，请检查安装范围。" };
    }
    if (!live.record.selectedRepositoryIds.includes(repo.id)) {
      await writeInstallationStage(env, user.userId, stage, { outcome: "failure", failureCode: "repository_not_selected", installationId: record.installationId, repositoryFullName, repositoryInAuthorizedList: true, repositorySelected: false, repositoryCount: live.repositories.length });
      return { ok: false, status: 403, reason: "repository_not_selected", message: "该仓库尚未在插件面板中选中，请先启用仓库访问。" };
    }
    await writeInstallationStage(env, user.userId, stage, { installationId: record.installationId, repositoryFullName, repositoryInAuthorizedList: true, repositorySelected: true, repositoryCount: live.repositories.length });
    const value = { ok: true, token: live.token, installationId: live.record.installationId, repository: repo };
    const tokenEntry = tokenCache.get(config.appId + ":" + record.installationId);
    const tokenExpiresAt = Number(tokenEntry?.expiresAt || 0);
    const expiresAt = Math.min(Date.now() + INSTALLATION_ACCESS_TTL_MS, tokenExpiresAt - TOKEN_MARGIN_MS);
    if (expiresAt > Date.now()) {
      installationAccessCache.set(cacheKey, { value, expiresAt, tokenExpiresAt });
      if (installationAccessCache.size > 1000) installationAccessCache.delete(installationAccessCache.keys().next().value);
    }
    return value;
  } catch (error) {
    const status = error.status || 503, detail = safeError(error, env);
    await writeInstallationStage(env, user.userId, stage, { outcome: "failure", error, installationId: record?.installationId, repositoryFullName }).catch(() => {});
    logInstallationValidationFailed({ error, status, installationId: record?.installationId, repositoryFullName, stage }); await writeAudit(env, user, "github.app.installation.validation_failed", { status, reason: detail }).catch(() => {});
    const missingConfig = /github_app_not_configured:([A-Z0-9_,]+)/.exec(detail)?.[1];
    const reason = missingConfig ? "GitHub App 配置缺少 " + missingConfig.split(",").join("、") + "，请补齐对应部署绑定。" : /github_app_config_missing|private_key_missing|app_id_missing/i.test(detail) ? "GitHub App 的应用编号或私钥配置不完整，请检查部署环境配置。" : /resource not accessible|integration.*permission|insufficient.*permission/i.test(detail) ? "GitHub App 安装无权访问目标仓库：安装令牌缺少所需权限，请补齐内容读取权限并重新授权。" : /inactive_or_account_mismatch|suspended/i.test(detail) ? "GitHub App 安装已暂停或账号不匹配，请重新连接正确的安装。" : status === 401 ? "GitHub App 身份或安装令牌已失效；系统已尝试刷新，请重新连接后重试。" : status === 403 ? "GitHub App 安装无权访问该仓库，请检查安装账号、仓库选择和 App 权限。" : status === 404 ? "找不到 GitHub App 安装或目标仓库，请确认安装仍存在且仓库名称正确。" : "暂时无法验证 GitHub App 安装状态（HTTP " + status + "）；底层原因已记录在审计中。";
    return { ok: false, status, reason: "github_installation_validation_failed", message: reason };
  }
}
