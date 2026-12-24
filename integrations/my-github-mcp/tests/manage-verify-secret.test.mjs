import test from "node:test";
import assert from "node:assert/strict";
import { provisionVerificationSecret, removeVerificationSecret } from "../manage-verify-secret.mjs";

const ACCOUNT = "09ed899db903b3657d82a62425f6afec";
const API_TOKEN = "cloudflare-api-token-fixture";
const VERIFY_TOKEN = "ephemeral-value-never-returned-or-logged-1234567890";
const COLLECTION = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/my-github-mcp/secrets`;

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

test("provision creates only the MCP_VERIFY_TOKEN secret and never returns its value", async () => {
  let captured;
  const result = await provisionVerificationSecret({
    accountId: ACCOUNT,
    apiToken: API_TOKEN,
    token: VERIFY_TOKEN,
    fetchImpl: async (url, init) => {
      captured = { url, init, body: JSON.parse(init.body) };
      return response({ success: true, result: { name: "MCP_VERIFY_TOKEN", type: "secret_text" } });
    }
  });
  assert.equal(captured.url, COLLECTION);
  assert.equal(captured.init.method, "PUT");
  assert.equal(captured.init.headers.Authorization, `Bearer ${API_TOKEN}`);
  assert.deepEqual(captured.body, { name: "MCP_VERIFY_TOKEN", type: "secret_text", text: VERIFY_TOKEN });
  assert.deepEqual(result, { status: "provisioned", secret_name: "MCP_VERIFY_TOKEN", value_returned: false });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(VERIFY_TOKEN));
});

test("provision rejects missing or short verification tokens before any API request", async () => {
  let requests = 0;
  await assert.rejects(() => provisionVerificationSecret({
    accountId: ACCOUNT,
    apiToken: API_TOKEN,
    token: "too-short",
    fetchImpl: async () => { requests++; return response({ success: true }); }
  }), /cloudflare_verification_secret_credentials_missing/);
  assert.equal(requests, 0);
});

test("cleanup deletes the verification secret and confirms it is absent", async () => {
  const calls = [];
  let present = true;
  const result = await removeVerificationSecret({
    accountId: ACCOUNT,
    apiToken: API_TOKEN,
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method });
      if (init.method === "GET") return response({ success: true, result: present ? [{ name: "MCP_VERIFY_TOKEN" }, { name: "MCP_DISPATCH_TOKEN" }] : [{ name: "MCP_DISPATCH_TOKEN" }] });
      if (init.method === "DELETE") { present = false; return response({ success: true, result: null }); }
      return response({ success: false }, 405);
    }
  });
  assert.deepEqual(calls.map(call => call.method), ["GET", "DELETE", "GET"]);
  assert.deepEqual(result, { status: "absent", secret_name: "MCP_VERIFY_TOKEN", was_present: true });
});

test("cleanup is idempotent when the verification secret is already absent", async () => {
  let deletes = 0;
  const result = await removeVerificationSecret({
    accountId: ACCOUNT,
    apiToken: API_TOKEN,
    fetchImpl: async (url, init) => {
      if (init.method === "DELETE") deletes++;
      return response({ success: true, result: [{ name: "MCP_DISPATCH_TOKEN" }] });
    }
  });
  assert.equal(deletes, 0);
  assert.deepEqual(result, { status: "absent", secret_name: "MCP_VERIFY_TOKEN", was_present: false });
});
