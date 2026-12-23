import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const LEGACY_PROVIDER_BINDINGS = Object.freeze({
  openai: "OPENAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  qwen: "QWEN_API_KEY",
  openrouter: "OPENROUTER_KEYS",
  groq: "GROQ_KEYS",
  nvidia: "NVIDIA_KEYS",
  volcano: "VOLCANO_API_KEY",
  zhipu: "ZHIPU_KEYS",
  huggingface: "HF_TOKEN",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_KEYS",
});

export function providerFromWrangler(config) {
  const match = config.match(/^PROVIDER\s*=\s*["']([^"']+)["']/m);
  return (match?.[1] || "groq").trim().toLowerCase();
}

function apiError(body, status) {
  const messages = (body?.errors || []).map((item) => item.message).filter(Boolean);
  return `Cloudflare API HTTP ${status}${messages.length ? `: ${messages.join("; ")}` : ""}`;
}

async function cloudflareRequest(path, token, options = {}) {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success === false) throw new Error(apiError(body, response.status));
  return body;
}

export async function preflight({ token, accountId, provider, appId, accessClientId, accessClientSecret }) {
  if (!token) throw new Error("Missing GitHub Actions secret CLOUDFLARE_API_TOKEN.");
  const verified = await cloudflareRequest("/user/tokens/verify", token);
  if (verified.result?.status !== "active") throw new Error(`Cloudflare API token status is ${verified.result?.status || "unknown"}.`);
  const detail = await cloudflareRequest(`/user/tokens/${verified.result.id}`, token);
  const policies = detail.result?.policies || [];
  const scope = `com.cloudflare.api.account.${accountId}`;
  const hasPermission = (name) => policies.some((p) =>
    p.effect === "allow" &&
    (p.resources?.[scope] === "*" || p.resources?.["com.cloudflare.api.account"] === "*") &&
    (p.permission_groups || []).some((g) => g.name === name)
  );
  if (!hasPermission("Workers Scripts Read")) throw new Error("Cloudflare token lacks Workers Scripts Read for the target account.");
  if (!hasPermission("Workers Scripts Write")) throw new Error("Cloudflare token lacks Workers Scripts Write for the target account.");
  if (!hasPermission("Access: Apps and Policies Read")) throw new Error("Cloudflare token lacks Access: Apps and Policies Read for the target account.");
  if (!hasPermission("Access: Service Tokens Read")) throw new Error("Cloudflare token lacks Access: Service Tokens Read for the target account.");
  if (!appId) throw new Error("Missing CF_ACCESS_APP_ID.");
  if (!accessClientId || !accessClientSecret) throw new Error("Missing production Access service-token secrets CF_ACCESS_CLIENT_ID or CF_ACCESS_CLIENT_SECRET.");
  const app = await cloudflareRequest(`/accounts/${accountId}/access/apps/${appId}`, token);
  if (app.result?.id !== appId) throw new Error("Cloudflare Access application lookup did not return the expected application.");
  const serviceTokens = await cloudflareRequest(`/accounts/${accountId}/access/service_tokens`, token);
  const serviceToken = (serviceTokens.result || []).find((item) => item.client_id === accessClientId);
  if (!serviceToken) throw new Error("Production Access service-token Client ID does not match an active Cloudflare service token.");
  const appPolicies = await cloudflareRequest(`/accounts/${accountId}/access/apps/${appId}/policies`, token);
  const policy = (appPolicies.result || []).find((item) => item.decision === "allow" && (item.include || []).some((rule) => rule.service_token?.token_id === serviceToken.id));
  if (!policy) throw new Error("V2 Access application has no allow policy for the configured production service token.");
  const settings = await cloudflareRequest(`/accounts/${accountId}/workers/scripts/openmanus-gateway/settings`, token);
  const bindingName = LEGACY_PROVIDER_BINDINGS[provider];
  if (!bindingName) throw new Error(`No legacy credential mapping exists for provider '${provider}'.`);
  const binding = (settings.result?.bindings || []).find((item) => item.name === bindingName);
  if (!binding || binding.type !== "plain_text" || typeof binding.text !== "string" || !binding.text.length) {
    throw new Error(`Legacy binding ${bindingName} is missing, not readable as plain_text, or empty.`);
  }
  return {
    tokenStatus: verified.result.status,
    readPermission: "granted",
    writePermission: "granted",
    accessReadPermission: "granted",
    serviceTokenReadPermission: "granted",
    accessApplication: "verified",
    serviceToken: "verified",
    serviceTokenPolicy: "verified",
    provider,
    sourceBinding: bindingName,
    sourceLength: Buffer.byteLength(binding.text, "utf8"),
  };
}

export async function transfer({ token, accountId, provider }) {
  if (!token) throw new Error("Missing GitHub Actions secret CLOUDFLARE_API_TOKEN.");
  const bindingName = LEGACY_PROVIDER_BINDINGS[provider];
  if (!bindingName) throw new Error(`No legacy credential mapping exists for provider '${provider}'.`);
  const settings = await cloudflareRequest(`/accounts/${accountId}/workers/scripts/openmanus-gateway/settings`, token);
  const binding = (settings.result?.bindings || []).find((item) => item.name === bindingName);
  if (!binding || binding.type !== "plain_text" || typeof binding.text !== "string" || !binding.text.length) {
    throw new Error(`Legacy binding ${bindingName} is missing, not readable as plain_text, or empty.`);
  }
  const value = binding.text;
  process.stdout.write(`::add-mask::${value}\n`);
  const result = await cloudflareRequest(`/accounts/${accountId}/workers/scripts/openmanus-v2/secrets`, token, {
    method: "PUT",
    body: JSON.stringify({ type: "secret_text", name: "AI_API_KEY", text: value }),
  });
  if (!result.success) throw new Error("Cloudflare rejected the V2 AI_API_KEY secret write.");
  return { provider, sourceBinding: bindingName, length: Buffer.byteLength(value, "utf8") };
}

async function main() {
  const mode = process.argv[2];
  const config = await readFile(resolve("wrangler.toml"), "utf8");
  const provider = providerFromWrangler(config);
  const input = {
    token: process.env.CLOUDFLARE_API_TOKEN,
    accountId: process.env.CF_ACCOUNT_ID,
    provider,
    appId: process.env.CF_ACCESS_APP_ID,
    accessClientId: process.env.CF_ACCESS_CLIENT_ID,
    accessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
  };
  if (!input.accountId) throw new Error("Missing CF_ACCOUNT_ID.");
  if (mode === "preflight") {
    const result = await preflight(input);
    console.log(`credential_preflight=success token=present provider=${result.provider} source=${result.sourceBinding} length=${result.sourceLength} workers_read=${result.readPermission} workers_write=${result.writePermission} access_read=${result.accessReadPermission} service_token_read=${result.serviceTokenReadPermission} access_application=${result.accessApplication} service_token=${result.serviceToken} service_token_policy=${result.serviceTokenPolicy}`);
    return;
  }
  if (mode === "transfer") {
    const result = await transfer(input);
    console.log(`credential_transfer=success provider=${result.provider} source=${result.sourceBinding} length=${result.length}`);
    return;
  }
  throw new Error("Usage: node scripts/cloudflare-credential-flow.mjs <preflight|transfer>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}