import { PROVIDERS, FAILOVER_ORDER, listConfiguredProviders } from "../providers/index.mjs";
import { PROVIDER_KEY_ENV_NAMES, parseKeys } from "../providers/keys.mjs";
import { evaluatePolicy } from "../policy/index.mjs";
import { json, readJson } from "../shared/http.mjs";
import { getGitHubAppStatus, githubAppAccess } from "./github-app.mjs";

export const APPROVAL_MODES = Object.freeze(["confirm_each", "pr_only", "auto_merge_docs"]);
export const ALERT_INTENSITIES = Object.freeze(["soft", "normal", "strong"]);
export const FONT_SIZES = Object.freeze(["sm", "md", "lg"]);

export function normalizeApprovalMode(value) {
  if (value === "direct_approve") return "pr_only";
  if (APPROVAL_MODES.includes(value)) return value;
  return "confirm_each";
}

export function defaultSettings(allowedRepos = []) {
  return {
    providerOrder: [...FAILOVER_ORDER],
    defaultProvider: "",
    defaultModel: "",
    rotateKeysOn429: true,
    approvalMode: "confirm_each",
    activeRepo: allowedRepos[0] || "",
    showArchived: false,
    alertIntensity: "normal",
    fontSize: "md",
    updatedAt: null,
  };
}

function settingsObjectKey(userId) {
  return userId + "\u0000__settings__";
}

export function listKeyBindings(env = {}) {
  const bindings = [];
  const primary = String(env.PROVIDER || "").trim().toLowerCase();
  if (typeof env.AI_API_KEY === "string" && env.AI_API_KEY.trim()) {
    const keys = parseKeys(env.AI_API_KEY);
    bindings.push({
      provider: primary || "primary",
      envName: "AI_API_KEY",
      configured: keys.length > 0,
      keyCount: keys.length,
      lengths: keys.map((k) => k.length),
    });
  }
  for (const [provider, envNames] of Object.entries(PROVIDER_KEY_ENV_NAMES)) {
    for (const envName of envNames) {
      const keys = parseKeys(env[envName]);
      if (keys.length > 0) {
        bindings.push({
          provider,
          envName,
          configured: true,
          keyCount: keys.length,
          lengths: keys.map((k) => k.length),
        });
      } else {
        bindings.push({
          provider,
          envName,
          configured: false,
          keyCount: 0,
          lengths: [],
        });
      }
    }
  }
  const infraNames = ["CLOUDFLARE_API_TOKEN", "MCP_DISPATCH_TOKEN"];
  for (const envName of infraNames) {
    const val = typeof env[envName] === "string" ? env[envName].trim() : "";
    bindings.push({
      provider: "infra",
      envName,
      configured: val.length > 0,
      keyCount: val.length > 0 ? 1 : 0,
      lengths: val.length > 0 ? [val.length] : [],
    });
  }
  return bindings;
}

function sanitizeSettings(raw, allowedRepos = [], base = null) {
  const d = base ? { ...base } : defaultSettings(allowedRepos);
  if (!raw || typeof raw !== "object") return d;
  if (Array.isArray(raw.providerOrder)) {
    const seen = new Set();
    const cleaned = [];
    for (const name of raw.providerOrder) {
      const key = String(name || "").trim().toLowerCase();
      if (Object.hasOwn(PROVIDERS, key) && !seen.has(key)) {
        seen.add(key);
        cleaned.push(key);
      }
    }
    for (const fallback of FAILOVER_ORDER) {
      if (!seen.has(fallback)) cleaned.push(fallback);
    }
    d.providerOrder = cleaned;
  }
  if (raw.defaultProvider !== undefined) {
    const p = String(raw.defaultProvider || "").trim().toLowerCase();
    d.defaultProvider = !p || Object.hasOwn(PROVIDERS, p) ? p : d.defaultProvider;
  }
  if (raw.defaultModel !== undefined) {
    d.defaultModel = String(raw.defaultModel || "").trim().slice(0, 120);
  }
  if (typeof raw.rotateKeysOn429 === "boolean") {
    d.rotateKeysOn429 = raw.rotateKeysOn429;
  }
  if (raw.approvalMode !== undefined) {
    d.approvalMode = normalizeApprovalMode(String(raw.approvalMode || "").trim());
  }
  if (raw.activeRepo !== undefined) {
    const r = String(raw.activeRepo || "").trim();
    if (!r || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) d.activeRepo = r;
  }
  if (typeof raw.showArchived === "boolean") {
    d.showArchived = raw.showArchived;
  }
  if (ALERT_INTENSITIES.includes(raw.alertIntensity)) {
    d.alertIntensity = raw.alertIntensity;
  }
  if (FONT_SIZES.includes(raw.fontSize)) {
    d.fontSize = raw.fontSize;
  }
  if (typeof raw.updatedAt === "string") {
    d.updatedAt = raw.updatedAt;
  }
  return d;
}

export async function readUserSettings(env, userId) {
  const allowedRepos = [];
  if (!env?.TASKS || !userId) return defaultSettings(allowedRepos);
  try {
    const stub = env.TASKS.get(env.TASKS.idFromName(settingsObjectKey(userId)));
    const res = await stub.fetch("https://task.internal/settings/read");
    if (!res.ok) return defaultSettings(allowedRepos);
    const saved = await res.json().catch(() => null);
    return sanitizeSettings(saved, allowedRepos);
  } catch {
    return defaultSettings(allowedRepos);
  }
}

export async function writeUserSettings(env, userId, patch) {
  const allowedRepos = [];
  const current = await readUserSettings(env, userId);
  if (patch.activeRepo !== undefined) {
    const r = String(patch.activeRepo || "").trim();
    if (r) {
      const access = await githubAppAccess(env, { userId }, r);
      if (!access.ok) return { ok: false, error: access.reason, message: access.message || "GitHub App 仓库授权校验未通过。", status: access.status || 403 };
    }
  }
  if (patch.defaultProvider !== undefined) {
    const p = String(patch.defaultProvider || "").trim().toLowerCase();
    if (p && !Object.hasOwn(PROVIDERS, p)) {
      return { ok: false, error: "provider_unsupported", status: 400 };
    }
  }
  if (patch.approvalMode !== undefined) {
    const m = String(patch.approvalMode || "").trim();
    if (m !== "direct_approve" && !APPROVAL_MODES.includes(m)) {
      return { ok: false, error: "invalid_approval_mode", status: 400 };
    }
  }
  if (patch.alertIntensity !== undefined && !ALERT_INTENSITIES.includes(patch.alertIntensity)) {
    return { ok: false, error: "invalid_alert_intensity", status: 400 };
  }
  if (patch.fontSize !== undefined && !FONT_SIZES.includes(patch.fontSize)) {
    return { ok: false, error: "invalid_font_size", status: 400 };
  }
  const next = sanitizeSettings({ ...patch, updatedAt: new Date().toISOString() }, allowedRepos, current);
  if (!env?.TASKS) return { ok: false, error: "tasks_storage_unavailable", status: 500 };
  const stub = env.TASKS.get(env.TASKS.idFromName(settingsObjectKey(userId)));
  const res = await stub.fetch("https://task.internal/settings/write", {
    method: "POST",
    body: JSON.stringify(next),
  });
  if (!res.ok) return { ok: false, error: "settings_write_http_" + res.status, status: 500 };
  return { ok: true, settings: next };
}

function authorize(user, capability, resource) {
  return evaluatePolicy({
    principal: { tenantId: user.userId, userId: user.userId, actorId: user.actorId, capabilitySet: [capability], resourceScope: resource },
    capability,
    resource,
  });
}

async function selectedRepositories(env, user) {
  const response = await getGitHubAppStatus(env, user);
  const connection = await response.json();
  return connection.status === "connected" ? connection.repositories.filter((repo) => repo.selected).map((repo) => repo.fullName) : [];
}

export async function getSettings(env, user) {
  const resource = { tenantId: user.userId, projectId: "__settings__", resourceId: user.userId };
  if (!authorize(user, "task:read", resource).allowed) return json({ error: "policy_denied" }, 403);
  const allowedRepos = await selectedRepositories(env, user);
  const settings = await readUserSettings(env, user.userId);
  return json({
    settings,
    allowedRepos,
    keyBindings: listKeyBindings(env),
    providers: listConfiguredProviders(env, {
      providerOrder: settings.providerOrder,
      preferredProvider: settings.defaultProvider || undefined,
      preferredModel: settings.defaultModel || undefined,
    }),
  });
}

export async function updateSettings(request, env, user) {
  const resource = { tenantId: user.userId, projectId: "__settings__", resourceId: user.userId };
  if (!authorize(user, "task:advance", resource).allowed) return json({ error: "policy_denied" }, 403);
  const body = await readJson(request);
  const result = await writeUserSettings(env, user.userId, body);
  if (!result.ok) return json({ error: result.error }, result.status || 400);
  const allowedRepos = await selectedRepositories(env, user);
  return json({
    settings: result.settings,
    allowedRepos,
    keyBindings: listKeyBindings(env),
    providers: listConfiguredProviders(env, {
      providerOrder: result.settings.providerOrder,
      preferredProvider: result.settings.defaultProvider || undefined,
      preferredModel: result.settings.defaultModel || undefined,
    }),
  });
}
