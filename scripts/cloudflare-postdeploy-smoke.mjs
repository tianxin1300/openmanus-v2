import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const base = "https://api.cloudflare.com/client/v4";
const accountId = process.env.CF_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const appId = process.env.CF_ACCESS_APP_ID;
const domain = process.env.CF_ACCESS_APP_DOMAIN;

async function cf(path, options = {}) {
  const response = await fetch(base + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success === false) {
    const errors = (body.errors || []).map((item) => item.message).filter(Boolean);
    throw new Error(`Cloudflare API HTTP ${response.status}${errors.length ? `: ${errors.join("; ")}` : ""}`);
  }
  return body;
}

export function extractWorkerVersion(response) {
  return response?.result?.items?.[0]?.id;
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

export async function postdeploySmoke() {
  if (!token || !accountId || !appId || !domain) throw new Error("Missing Cloudflare deployment or Access configuration.");
  const versions = await cf(`/accounts/${accountId}/workers/scripts/openmanus-v2/versions?per_page=1`);
  const version = extractWorkerVersion(versions);
  if (!version) throw new Error("Cloudflare did not return a deployed Worker version ID.");
  const origin = `https://${domain}`;
  const anonymous = await fetch(`${origin}/api/session`, { redirect: "manual" });
  const anonymousStatus = anonymous.status;
  if (![302, 403].includes(anonymousStatus)) {
    throw new Error(`Unauthenticated API request was not blocked by Cloudflare Access; received HTTP ${anonymousStatus}.`);
  }

  let serviceTokenId;
  let policyId;
  try {
    const created = await cf(`/accounts/${accountId}/access/service_tokens`, {
      method: "POST",
      body: JSON.stringify({ name: `openmanus-v2-ci-${process.env.GITHUB_RUN_ID || Date.now()}`, duration: "15m" }),
    });
    serviceTokenId = created.result?.id;
    const clientId = created.result?.client_id;
    const clientSecret = created.result?.client_secret;
    if (!serviceTokenId || !clientId || !clientSecret) throw new Error("Cloudflare did not return complete ephemeral Access service-token credentials.");
    process.stdout.write(`::add-mask::${clientId}\n::add-mask::${clientSecret}\n`);
    const policy = await cf(`/accounts/${accountId}/access/apps/${appId}/policies`, {
      method: "POST",
      body: JSON.stringify({
        name: `Temporary CI health check ${process.env.GITHUB_RUN_ID || ""}`,
        decision: "allow",
        include: [{ service_token: { token_id: serviceTokenId } }],
        exclude: [],
        require: [],
        precedence: 2,
      }),
    });
    policyId = policy.result?.id;
    if (!policyId) throw new Error("Cloudflare did not return the temporary Access policy ID.");

    let health;
    let lastStatus;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      health = await fetch(`${origin}/api/session`, {
        redirect: "manual",
        headers: {
          "CF-Access-Client-Id": clientId,
          "CF-Access-Client-Secret": clientSecret,
        },
      });
      lastStatus = health.status;
      if (lastStatus === 200) break;
      await sleep(1500);
    }
    if (lastStatus !== 200) throw new Error(`Authenticated API health check failed with HTTP ${lastStatus}.`);
    const payload = await health.json();
    if (payload.authenticated !== true || !payload.user) throw new Error("Authenticated API health response did not confirm a principal.");
    return { version, anonymousStatus, authenticatedStatus: lastStatus, authenticated: true };
  } finally {
    const cleanupErrors = [];
    if (policyId) {
      try { await cf(`/accounts/${accountId}/access/apps/${appId}/policies/${policyId}`, { method: "DELETE" }); }
      catch (error) { cleanupErrors.push(`temporary Access policy cleanup failed: ${error.message}`); }
    }
    if (serviceTokenId) {
      try { await cf(`/accounts/${accountId}/access/service_tokens/${serviceTokenId}`, { method: "DELETE" }); }
      catch (error) { cleanupErrors.push(`temporary Access service-token cleanup failed: ${error.message}`); }
    }
    if (cleanupErrors.length) throw new Error(cleanupErrors.join("; "));
  }
}

async function main() {
  const result = await postdeploySmoke();
  console.log(`worker_version=${result.version} unauthenticated_api_status=${result.anonymousStatus} authenticated_api_status=${result.authenticatedStatus} authenticated_health=success`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}