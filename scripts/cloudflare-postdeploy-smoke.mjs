import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const base = "https://api.cloudflare.com/client/v4";
const accountId = process.env.CF_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const domain = process.env.CF_ACCESS_APP_DOMAIN;
const clientId = process.env.CF_ACCESS_CLIENT_ID;
const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET;
const repo = process.env.EXPECTED_REPO || "tianxin1300/openmanus-v2";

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

function safeValue(value) {
  if (typeof value === "string") return value.slice(0, 200);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  return value === undefined ? null : `[non-scalar:${typeof value}]`;
}

function diagnostic({ response, parsed, body, requestId, failure }) {
  const repos = Array.isArray(body?.repos)
    ? body.repos.slice(0, 20).map((value) => safeValue(value))
    : safeValue(body?.repos);
  const tasksIsArray = Array.isArray(body?.tasks);
  return {
    check: "repository_scoped_thread_index_read",
    status: failure ? "FAIL" : "PASS",
    timestamp: new Date().toISOString(),
    hostname: new URL(`https://${domain}`).hostname,
    request_id: requestId,
    http_status: response.status,
    json_parse_success: parsed,
    top_level_fields: body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [],
    repos,
    tasks_type: Array.isArray(body?.tasks) ? "array" : body?.tasks === null ? "null" : typeof body?.tasks,
    tasks_length: tasksIsArray ? body.tasks.length : null,
    error: safeValue(body?.error),
    code: safeValue(body?.code),
    ...(failure ? { failure } : {}),
  };
}

export async function repositoryScopedThreadIndexSmoke() {
  const requestId = process.env.REQUEST_ID || crypto.randomUUID();
  const url = new URL("/api/tasks", `https://${domain}`);
  url.searchParams.set("repo", repo);
  const response = await fetch(url, {
    headers: {
      "CF-Access-Client-Id": clientId,
      "CF-Access-Client-Secret": clientSecret,
      "x-request-id": requestId,
    },
    signal: AbortSignal.timeout(10000),
    redirect: "manual",
  });

  let body;
  try {
    body = JSON.parse(await response.text());
  } catch {
    const result = diagnostic({ response, parsed: false, body: null, requestId, failure: "json_parse_failed" });
    console.log(JSON.stringify(result));
    throw new Error("Repository thread index smoke failed: JSON parse failed.");
  }

  if (!response.ok) {
    const result = diagnostic({ response, parsed: true, body, requestId, failure: "http_status_not_ok" });
    console.log(JSON.stringify(result));
    throw new Error(`Repository thread index smoke failed: HTTP ${response.status}.`);
  }

  const validRepos = Array.isArray(body?.repos) && body.repos.includes(repo);
  const validTasks = Array.isArray(body?.tasks);
  if (!validRepos || !validTasks) {
    const result = diagnostic({
      response,
      parsed: true,
      body,
      requestId,
      failure: "response_contract_failed",
    });
    console.log(JSON.stringify(result));
    throw new Error("Repository thread index smoke failed: response contract mismatch.");
  }

  const result = diagnostic({ response, parsed: true, body, requestId, failure: null });
  console.log(JSON.stringify(result));
  return { taskCount: body.tasks.length, requestId };
}

export async function postdeploySmoke() {
  const smokeOnly = process.env.SMOKE_ONLY === "true";
  if (!domain || !clientId || !clientSecret) {
    throw new Error("Missing Cloudflare Access service-token configuration.");
  }

  let version = null;
  if (!smokeOnly) {
    if (!token || !accountId) {
      throw new Error("Missing Cloudflare deployment API configuration.");
    }
    const versions = await cf(`/accounts/${accountId}/workers/scripts/openmanus-v2/versions?per_page=1`);
    version = extractWorkerVersion(versions);
    if (!version) throw new Error("Cloudflare did not return a deployed Worker version ID.");
  }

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
  console.log(JSON.stringify({
    check: "anonymous_access_and_authenticated_session",
    status: "PASS",
    unauthenticated_http_status: anonymousStatus,
    authenticated_http_status: authenticatedStatus,
  }));

  const index = smokeOnly ? await repositoryScopedThreadIndexSmoke() : { taskCount: null, requestId: null };
  return { version, anonymousStatus, authenticatedStatus, authenticated: true, ...index };
}

async function main() {
  const result = await postdeploySmoke();
  console.log(`worker_version=${result.version || "not-queried"} unauthenticated_api_status=${result.anonymousStatus} authenticated_api_status=${result.authenticatedStatus} task_count=${result.taskCount}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
