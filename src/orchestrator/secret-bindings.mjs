import { json, readJson } from "../shared/http.mjs";
import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { auditFor } from "../audit/index.mjs";
import { createExecutionEnvelope } from "../contracts/v1/execution-context.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { githubAppAccess } from "./github-app.mjs";
import { listKeyBindings } from "./settings.mjs";

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ALLOWED_TARGETS = new Set(["cloudflare", "github", "both"]);
const ALLOWED_KINDS = new Set(["secret", "var"]);
const RESERVED_PLATFORM_KEYS = new Set([
  "CLOUDFLARE_API_TOKEN",
  "CF_API_TOKEN",
  "GATEWAY_GITHUB_TOKEN",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_CLIENT_SECRET",
  "MCP_DISPATCH_TOKEN",
  "MCP_DISPATCH_TOKEN_SECONDARY",
  "ACCESS_TEAM_DOMAIN",
  "ACCESS_POLICY_AUD",
]);

function secretBindingsObjectKey(userId) {
  return String(userId) + "\u0000__secret_bindings__";
}

export async function readUserSecretBindings(env, userId) {
  if (!env?.TASKS || !userId) return [];
  try {
    const stub = env.TASKS.get(env.TASKS.idFromName(secretBindingsObjectKey(userId)));
    const res = await stub.fetch("https://task.internal/settings/read");
    if (!res.ok) return [];
    const data = await res.json().catch(() => null);
    return Array.isArray(data?.entries) ? data.entries : [];
  } catch {
    return [];
  }
}

async function recordUserSecretBinding(env, userId, entry) {
  if (!env?.TASKS || !userId) return;
  const current = await readUserSecretBindings(env, userId);
  const filtered = current.filter((item) => !(item.keyName === entry.keyName && item.target === entry.target && (item.repo || "") === (entry.repo || "")));
  filtered.push(entry);
  const stub = env.TASKS.get(env.TASKS.idFromName(secretBindingsObjectKey(userId)));
  await stub.fetch("https://task.internal/settings/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entries: filtered }),
  });
}

function cfApiBase(accountId, workerName) {
  return "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(accountId) + "/workers/scripts/" + encodeURIComponent(workerName);
}

async function writeCloudflareBinding({ env, keyName, value, kind, fetchFn }) {
  const cfToken = String(env.CLOUDFLARE_API_TOKEN || "");
  const accountId = String(env.CF_ACCOUNT_ID || "");
  const workerName = String(env.CF_WORKER_NAME || "");
  if (!cfToken || !accountId || !workerName) {
    return { ok: false, target: "cloudflare", status: 409, error: "cloudflare_credentials_incomplete" };
  }
  const url = cfApiBase(accountId, workerName) + (kind === "var" ? "/settings" : "/secrets");
  const payload = kind === "var"
    ? { bindings: [{ type: "plain_text", name: keyName, text: value }] }
    : { name: keyName, text: value, type: "secret_text" };
  const res = await fetchFn(url, {
    method: kind === "var" ? "PATCH" : "PUT",
    headers: {
      Authorization: "Bearer " + cfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    return { ok: false, target: "cloudflare", status: res.status || 502, error: "cloudflare_write_http_" + res.status };
  }
  return { ok: true, target: "cloudflare", kind, keyName, valueLength: value.length, workerName };
}

async function writeGitHubBinding({ env, repo, keyName, value, kind, fetchFn, encryptSecret, encryptedValue, keyId }) {
  const ghToken = String(env.GATEWAY_GITHUB_TOKEN || "");
  if (!ghToken) {
    return { ok: false, target: "github", status: 409, error: "github_token_missing" };
  }
  const headers = {
    Authorization: "Bearer " + ghToken,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "openmanus-secret-binder",
  };
  if (kind === "var") {
    const base = "https://api.github.com/repos/" + repo + "/actions/variables";
    const patchRes = await fetchFn(base + "/" + encodeURIComponent(keyName), {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: keyName, value }),
    });
    if (patchRes.ok) {
      return { ok: true, target: "github", kind: "var", keyName, valueLength: value.length, repo, updated: true };
    }
    if (patchRes.status !== 404) {
      return { ok: false, target: "github", status: patchRes.status || 502, error: "github_var_patch_http_" + patchRes.status };
    }
    const postRes = await fetchFn(base, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: keyName, value }),
    });
    if (!postRes.ok) {
      return { ok: false, target: "github", status: postRes.status || 502, error: "github_var_create_http_" + postRes.status };
    }
    return { ok: true, target: "github", kind: "var", keyName, valueLength: value.length, repo, created: true };
  }
  let sealedValue = typeof encryptedValue === "string" && encryptedValue ? encryptedValue : "";
  let sealedKeyId = typeof keyId === "string" && keyId ? keyId : "";
  if (!sealedValue || !sealedKeyId) {
    if (typeof encryptSecret !== "function") {
      return { ok: false, target: "github", status: 501, error: "github_secret_sealer_unavailable" };
    }
    const pkRes = await fetchFn("https://api.github.com/repos/" + repo + "/actions/secrets/public-key", { headers });
    if (!pkRes.ok) {
      return { ok: false, target: "github", status: pkRes.status || 502, error: "github_public_key_http_" + pkRes.status };
    }
    const pkData = await pkRes.json().catch(() => ({}));
    if (!pkData?.key || !pkData?.key_id) {
      return { ok: false, target: "github", status: 502, error: "github_public_key_invalid" };
    }
    sealedValue = await encryptSecret(value, pkData.key);
    sealedKeyId = pkData.key_id;
  }
  const putRes = await fetchFn("https://api.github.com/repos/" + repo + "/actions/secrets/" + encodeURIComponent(keyName), {
    method: "PUT",
    headers,
    body: JSON.stringify({ encrypted_value: sealedValue, key_id: sealedKeyId }),
  });
  if (!putRes.ok) {
    return { ok: false, target: "github", status: putRes.status || 502, error: "github_secret_put_http_" + putRes.status };
  }
  return { ok: true, target: "github", kind: "secret", keyName, valueLength: value.length, repo };
}

export async function listSecretBindingsMetadata(env, principal) {
  if (!principal?.userId || principal.actorType !== "user") {
    return json({ error: "user_auth_required" }, 403);
  }
  const userBindings = await readUserSecretBindings(env, principal.userId);
  return json({
    scope: "user:" + principal.userId,
    bindings: listKeyBindings(env),
    userBindings,
  });
}

export async function writeSecretBinding(request, env, principal, options = {}) {
  if (!principal?.userId || principal.actorType !== "user") {
    return json({ error: "user_auth_required" }, 403);
  }
  const actorId = String(principal.actorId || principal.userId);
  const body = await readJson(request).catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "invalid_json" }, 400);
  const keyName = String(body.name || "").trim();
  const value = typeof body.value === "string" ? body.value : "";
  const target = String(body.target || "cloudflare").trim().toLowerCase();
  const kind = String(body.kind || "secret").trim().toLowerCase();
  const repo = typeof body.repo === "string" ? body.repo.trim() : "";
  const hasPreEncrypted = typeof body.encryptedValue === "string" && body.encryptedValue.length > 0 && typeof body.keyId === "string" && body.keyId.length > 0;

  if (!SECRET_NAME_RE.test(keyName)) return json({ error: "invalid_secret_name" }, 400);
  if (RESERVED_PLATFORM_KEYS.has(keyName)) return json({ error: "reserved_platform_key_denied" }, 403);
  if (!ALLOWED_TARGETS.has(target)) return json({ error: "invalid_target" }, 400);
  if (!ALLOWED_KINDS.has(kind)) return json({ error: "invalid_kind" }, 400);
  if (!value && !(target === "github" && kind === "secret" && hasPreEncrypted)) {
    return json({ error: "secret_value_required" }, 400);
  }
  if ((target === "github" || target === "both") && !repo) {
    return json({ error: "repo_required_for_github_target" }, 400);
  }
  if (repo) {
    const access = await githubAppAccess(env, principal, repo);
    if (!access?.ok) return json({ error: access?.reason || "repository_not_authorized" }, access?.status || 403);
  }

  const projectId = repo || "__secrets__";
  const taskId = "secret-write-" + keyName.toLowerCase();
  const resource = { tenantId: principal.userId, projectId, resourceId: taskId };
  const policyDecision = evaluatePolicy({
    principal: {
      tenantId: principal.userId,
      userId: principal.userId,
      actorId,
      capabilitySet: ["task:advance"],
      resourceScope: resource,
    },
    capability: "task:advance",
    resource,
  });
  const ctx = createExecutionEnvelope({
    user: principal.userId,
    repo: repo || "chat",
    ref: "main",
    taskId,
    operation: "settings.secret.write",
    policy: policyDecision,
  });
  const bindCheck = assertPolicyBinding({
    context: ctx,
    policyDecision,
    scope: { principal: principal.userId, repo: repo || "chat", ref: "main", task: taskId },
    requireRepo: Boolean(repo),
  });
  if (!policyDecision.allowed || !bindCheck.ok) {
    return json({ error: "policy_denied", reason: bindCheck.reason || policyDecision.reason }, 403);
  }

  const fetchFn = options.fetchFn || globalThis.fetch;
  const results = [];
  const auditTask = {
    taskId,
    userId: principal.userId,
    repo: projectId,
    correlationId: ctx.correlation_id,
    executionContext: ctx,
  };

  try {
    if (target === "cloudflare" || target === "both") {
      results.push(await writeCloudflareBinding({ env, keyName, value, kind, fetchFn }));
    }
    if (target === "github" || target === "both") {
      results.push(await writeGitHubBinding({
        env, repo, keyName, value, kind, fetchFn,
        encryptSecret: options.encryptSecret,
        encryptedValue: body.encryptedValue,
        keyId: body.keyId,
      }));
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactAllSecrets(rawMsg.replaceAll(value, "[REDACTED]"), env);
    await auditFor(env, auditTask).writeBound("settings.secret.write_failed", {
      actor_id: actorId,
      key_name: keyName,
      target,
      kind,
      value_length: value.length,
      scope: "user:" + principal.userId,
      error: safeMsg,
    }).catch(() => {});
    return json({ ok: false, error: "secret_write_failed", message: safeMsg }, 502);
  }

  const allOk = results.every((r) => r.ok);
  const status = allOk ? 200 : (results[0]?.status || 502);
  const updatedAt = new Date().toISOString();
  for (const r of results) {
    if (!r.ok) continue;
    await recordUserSecretBinding(env, principal.userId, {
      keyName,
      target: r.target,
      kind,
      repo: r.repo || "",
      workerName: r.workerName || "",
      valueLength: value.length,
      actorId,
      updatedAt,
    }).catch(() => {});
  }
  // Zero plaintext: audit stores only key name, actor ID, target, kind, scope, and length.
  await auditFor(env, auditTask).writeBound(allOk ? "settings.secret.updated" : "settings.secret.write_partial", {
    actor_id: actorId,
    key_name: keyName,
    target,
    kind,
    value_length: value.length,
    scope: "user:" + principal.userId,
    targets: results.map((r) => ({ target: r.target, ok: r.ok, ...(r.error ? { error: r.error } : {}) })),
  }).catch(() => {});

  return json({
    ok: allOk,
    keyName,
    target,
    kind,
    valueLength: value.length,
    scope: "user:" + principal.userId,
    results: results.map((r) => ({
      target: r.target,
      ok: r.ok,
      ...(r.error ? { error: r.error } : {}),
      ...(r.repo ? { repo: r.repo } : {}),
      ...(r.workerName ? { workerName: r.workerName } : {}),
    })),
  }, status);
}
