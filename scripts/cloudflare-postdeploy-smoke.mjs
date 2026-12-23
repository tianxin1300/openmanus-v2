import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const base = "https://api.cloudflare.com/client/v4";
const accountId = process.env.CF_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const domain = process.env.CF_ACCESS_APP_DOMAIN;
const clientId = process.env.CF_ACCESS_CLIENT_ID;
const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET;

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

export async function postdeploySmoke() {
  if (!token || !accountId || !domain || !clientId || !clientSecret) {
    throw new Error("Missing Cloudflare deployment or persistent Access service-token configuration.");
  }
  const versions = await cf(`/accounts/${accountId}/workers/scripts/openmanus-v2/versions?per_page=1`);
  const version = extractWorkerVersion(versions);
  if (!version) throw new Error("Cloudflare did not return a deployed Worker version ID.");

  const origin = `https://${domain}`;
  const anonymous = await fetch(`${origin}/api/session`, { redirect: "manual" });
  const anonymousStatus = anonymous.status;
  if (![302, 403].includes(anonymousStatus)) {
    throw new Error(`Unauthenticated API request was not blocked by Cloudflare Access; received HTTP ${anonymousStatus}.`);
  }

  const health = await fetch(`${origin}/api/session`, {
    redirect: "manual",
    headers: {
      "CF-Access-Client-Id": clientId,
      "CF-Access-Client-Secret": clientSecret,
    },
  });
  const authenticatedStatus = health.status;
  if (authenticatedStatus !== 200) {
    throw new Error(`Authenticated API health check failed with HTTP ${authenticatedStatus}.`);
  }
  const payload = await health.json();
  if (payload.authenticated !== true || !payload.user) {
    throw new Error("Authenticated API health response did not confirm a principal.");
  }
  return { version, anonymousStatus, authenticatedStatus, authenticated: true };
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
