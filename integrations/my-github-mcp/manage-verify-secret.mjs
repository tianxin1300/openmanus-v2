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
  const readNames = async () => {
    const payload = await request(collection, "GET", apiToken, undefined, fetchImpl);
    if (!Array.isArray(payload.result)) throw new Error("cloudflare_verification_secret_inventory_invalid");
    return payload.result.map(item => item?.name).filter(name => typeof name === "string");
  };
  const before = await readNames();
  if (before.includes(SECRET_NAME)) {
    await request(`${collection}/${SECRET_NAME}`, "DELETE", apiToken, undefined, fetchImpl);
  }
  const after = await readNames();
  if (after.includes(SECRET_NAME)) throw new Error("cloudflare_verification_secret_cleanup_unconfirmed");
  return { status: "absent", secret_name: SECRET_NAME, was_present: before.includes(SECRET_NAME) };
}

async function main() {
  const mode = process.argv[2];
  const common = { accountId: process.env.CLOUDFLARE_ACCOUNT_ID, apiToken: process.env.CLOUDFLARE_API_TOKEN };
  if (mode === "create") {
    const result = await provisionVerificationSecret({ ...common, token: process.env.MCP_VERIFY_TOKEN });
    console.log(JSON.stringify(result));
    return;
  }
  if (mode === "delete") {
    const result = await removeVerificationSecret(common);
    console.log(JSON.stringify(result));
    return;
  }
  throw new Error("usage: node manage-verify-secret.mjs <create|delete>");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
