import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const API = "https://api.cloudflare.com/client/v4";
const SCRIPT_NAME = "my-github-mcp";
const SECRET_NAME = "MCP_VERIFY_TOKEN";

function endpoint(accountId) {
  if (!/^[a-f0-9]{32}$/i.test(String(accountId || ""))) throw new Error("cloudflare_account_id_missing_or_invalid");
  return `${API}/accounts/${accountId}/workers/scripts/${SCRIPT_NAME}/secrets`;
}

async function request(url, method, apiToken, body, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  } catch {
    throw new Error("cloudflare_verification_secret_api_unavailable");
  }
  let payload;
  try { payload = await response.json(); } catch { throw new Error("cloudflare_verification_secret_response_invalid"); }
  if (!response.ok || payload?.success !== true) {
    throw new Error(`cloudflare_verification_secret_api_failed_http_${response.status}`);
  }
  return payload;
}

async function readNames(collection, apiToken, fetchImpl) {
  const payload = await request(collection, "GET", apiToken, undefined, fetchImpl);
  if (!Array.isArray(payload.result)) throw new Error("cloudflare_verification_secret_inventory_invalid");
  return payload.result.map(item => item?.name).filter(name => typeof name === "string");
}

export async function inspectVerificationSecret({ accountId, apiToken, fetchImpl = fetch }) {
  if (typeof apiToken !== "string" || !apiToken) throw new Error("cloudflare_api_token_missing");
  const names = await readNames(endpoint(accountId), apiToken, fetchImpl);
  return { status: names.includes(SECRET_NAME) ? "present" : "absent", secret_name: SECRET_NAME };
}

export async function inspectVerificationSecret({ accountId, apiToken, fetchImpl = fetch }) {
  if (typeof apiToken !== "string" || !apiToken) throw new Error("cloudflare_api_token_missing");
  const payload = await request(endpoint(accountId), "GET", apiToken, undefined, fetchImpl);
  if (!Array.isArray(payload.result)) throw new Error("cloudflare_verification_secret_inventory_invalid");
  const present = payload.result.some(item => item?.name === SECRET_NAME);
  return { status: present ? "present" : "absent", secret_name: SECRET_NAME };
}

export async function provisionVerificationSecret({ accountId, apiToken, token, fetchImpl = fetch }) {
  if (typeof apiToken !== "string" || !apiToken || typeof token !== "string" || token.length < 32) {
    throw new Error("cloudflare_verification_secret_credentials_missing");
  }
  await request(endpoint(accountId), "PUT", apiToken, { name: SECRET_NAME, type: "secret_text", text: token }, fetchImpl);
  return { status: "provisioned", secret_name: SECRET_NAME, value_returned: false };
}

export async function removeVerificationSecret({ accountId, apiToken, fetchImpl = fetch }) {
  if (typeof apiToken !== "string" || !apiToken) throw new Error("cloudflare_api_token_missing");
  const collection = endpoint(accountId);
  const before = await readNames(collection, apiToken, fetchImpl);
  if (before.includes(SECRET_NAME)) {
    await request(`${collection}/${SECRET_NAME}`, "DELETE", apiToken, undefined, fetchImpl);
  }
  const after = await readNames(collection, apiToken, fetchImpl);
  if (after.includes(SECRET_NAME)) throw new Error("cloudflare_verification_secret_cleanup_unconfirmed");
  return { status: "absent", secret_name: SECRET_NAME, was_present: before.includes(SECRET_NAME) };
}

async function main() {
  const mode = process.argv[2];
  const common = { accountId: process.env.CLOUDFLARE_ACCOUNT_ID, apiToken: process.env.CLOUDFLARE_API_TOKEN };
  if (mode === "inspect") {
    console.log(JSON.stringify(await inspectVerificationSecret(common)));
    return;
  }
  if (mode === "inspect") {
    const payload = await request(endpoint(common.accountId), "GET", common.apiToken, undefined, fetch);
    if (!Array.isArray(payload.result)) throw new Error("cloudflare_verification_secret_inventory_invalid");
    const present = payload.result.some(item => item?.name === SECRET_NAME);
    console.log(JSON.stringify({ status: present ? "present" : "absent", secret_name: SECRET_NAME }));
    return;
  }
  if (mode === "create") {
    console.log(JSON.stringify(await provisionVerificationSecret({ ...common, token: process.env.MCP_VERIFY_TOKEN })));
    return;
  }
  if (mode === "delete") {
    console.log(JSON.stringify(await removeVerificationSecret(common)));
    return;
  }
  throw new Error("usage: node manage-verify-secret.mjs <inspect|create|delete>");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
