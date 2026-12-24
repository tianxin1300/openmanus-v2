import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export async function verifyLegacyBuildsDisconnected({ accountId, token, fetchImpl = fetch }) {
  if (!accountId || !token) throw new Error("cloudflare_account_id_or_api_token_missing");

  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/builds/workers/my-github-mcp`;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const configResponse = await fetchImpl(base, { method: "GET", headers, signal: AbortSignal.timeout(20000) });
  if (configResponse.status !== 404) {
    throw new Error(`legacy_workers_builds_config_expected_404_got_${configResponse.status}`);
  }

  const triggersResponse = await fetchImpl(`${base}/triggers`, { method: "GET", headers, signal: AbortSignal.timeout(20000) });
  if (!triggersResponse.ok) throw new Error(`legacy_workers_builds_triggers_http_${triggersResponse.status}`);
  const payload = await triggersResponse.json();
  if (payload?.success !== true || !Array.isArray(payload.result) || payload.result.length !== 0) {
    throw new Error("legacy_workers_builds_triggers_not_empty");
  }
  return { config_status: configResponse.status, triggers_status: triggersResponse.status, trigger_count: payload.result.length };
}

async function main() {
  const report = await verifyLegacyBuildsDisconnected({
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    token: process.env.CLOUDFLARE_API_TOKEN
  });
  console.log(JSON.stringify({ check: "legacy_workers_builds_disconnected", status: "PASS", ...report }));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `## Legacy Cloudflare Workers Builds check\n\n- Status: PASS\n- my-github-mcp Builds config: HTTP ${report.config_status} (404)\n- Triggers: HTTP ${report.triggers_status}, count ${report.trigger_count}\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
