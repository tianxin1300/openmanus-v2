// Per-isolate GitHub Installation token and authorization caches.
const tokenCache = new Map();
const accessCaches = new WeakMap();

export async function getInstallationToken(env, installationId, appConfig, appJwt, githubRequest, marginMs) {
  const config = appConfig(env);
  if (!config.ok) throw new Error("github_app_not_configured");
  const key = config.appId + ":" + installationId;
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + marginMs) return cached.token;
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

export function getInstallationTokenExpiresAt(appId, installationId) {
  return Number(tokenCache.get(String(appId) + ":" + String(installationId))?.expiresAt || 0);
}

export function invalidateInstallationToken(appId, installationId) {
  tokenCache.delete(String(appId) + ":" + String(installationId));
}

function accessCache(env) {
  const binding = env?.CONNECTIONS;
  if (!binding || (typeof binding !== "object" && typeof binding !== "function")) return null;
  let cache = accessCaches.get(binding);
  if (!cache) { cache = new Map(); accessCaches.set(binding, cache); }
  return cache;
}

export function getCachedGithubAppAccess(env, key, marginMs) {
  const cache = accessCache(env);
  const entry = cache?.get(key);
  if (entry && entry.expiresAt > Date.now() && entry.tokenExpiresAt > Date.now() + marginMs) return entry.value;
  if (entry) cache.delete(key);
  return null;
}

export function setCachedGithubAppAccess(env, key, value, tokenExpiresAt, ttlMs, marginMs) {
  const cache = accessCache(env);
  const expiresAt = Math.min(Date.now() + ttlMs, tokenExpiresAt - marginMs);
  if (!cache || expiresAt <= Date.now()) return;
  cache.set(key, { value, expiresAt, tokenExpiresAt });
  if (cache.size > 1000) cache.delete(cache.keys().next().value);
}

export function clearGithubAppAccessCache(userId, env, appId = String(env?.GITHUB_APP_ID || "").trim()) {
  const cache = accessCache(env);
  if (!cache) return;
  if (!userId) { cache.clear(); return; }
  const prefix = String(appId || "") + ":" + String(userId) + ":";
  for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
}

export function invalidateGithubAppAccessCache(userId, env, appId) {
  clearGithubAppAccessCache(userId, env, appId);
}
