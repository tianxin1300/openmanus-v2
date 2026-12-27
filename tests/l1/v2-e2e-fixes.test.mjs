import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.mjs";
import { sanitizePlan } from "../../src/orchestrator/plan.mjs";
import { getBranch } from "../../src/tools/github.mjs";

const ISSUER = "https://juheti-open-pages.cloudflareaccess.com";
const AUD = "aud-fixture-v2";
const KID = "kid-e2e-fixes";

function b64url(bytes) { return Buffer.from(bytes).toString("base64url"); }

test("sanitizePlan normalizes uppercase and spaced step IDs to lowercase slugs, deduplicates, drops empty/reserved, and summarizes unusable plans", () => {
  const steps = sanitizePlan({
    steps: [
      { id: "Step 1: Create Docs", title: "更新项目文档" },
      { id: "step-1-create-docs", title: "Duplicate after normalization" },
      { id: "  !!  ", title: "Empty after normalization" },
      { id: "VERIFICATION", title: "Reserved node must be dropped" },
      { id: "Update_README", title: "更新项目文档" }
    ]
  });
  assert.deepEqual(steps, [
    { id: "step-1-create-docs", title: "更新项目文档", status: "pending", source: "model" },
    { id: "update_readme", title: "更新项目文档", status: "pending", source: "model" }
  ]);
  const badPlan = { steps: [{ id: "  ", title: "blank" }, { id: "Approval", title: "reserved" }] };
  assert.throws(
    () => sanitizePlan(badPlan),
    (err) => {
      assert.match(err.message, /^model_plan_has_no_usable_steps:/);
      assert.ok(err.message.includes("blank"));
      assert.ok(err.message.includes("Approval"));
      return true;
    }
  );
});

test("Worker fails closed with structured 503 JSON when chat persistence storage is unavailable", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: KID, kty: "RSA" };
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID }));
  const payload = b64url(JSON.stringify({ iss: ISSUER, aud: [AUD], sub: "human-test-user", email: "human@example.com", exp: now + 300 }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(header + "." + payload));
  const jwt = header + "." + payload + "." + b64url(sig);

  const secretKey = "gsk_super_secret_should_be_redacted";
  const env = {
    CF_ACCESS_TEAM_DOMAIN: ISSUER,
    CF_ACCESS_AUD: AUD,
    PROVIDER: "groq",
    AI_API_KEY: secretKey,
    AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2",
    AUDIT: { idFromName: (k) => k, get: () => ({ fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 201 }) }) },
    ASSETS: { fetch: async () => new Response("asset") }
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === ISSUER + "/cdn-cgi/access/certs") {
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("unexpected_provider_boom_" + secretKey);
  };
  try {
    const res = await worker.fetch(new Request("https://openmanus-v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-access-jwt-assertion": jwt },
      body: JSON.stringify({ message: "Create a test note", repo: "tianxin1300/openmanus-v2", conversationId: "chat-00000000-0000-4000-8000-000000000416", threadId: "chat-00000000-0000-4000-8000-000000000416", turnId: "00000000-0000-4000-8000-000000000416" })
    }), env);
    assert.ok(res.status >= 500 && res.status < 600);
    const body = await res.json();
    assert.ok(typeof body.error === "string" && body.error.length > 0);
    assert.ok(typeof body.message === "string" && body.message.length > 0);
    assert.ok(!body.message.includes(secretKey));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("GitHub MCP calls use redirect manual and reject 3xx responses without following redirects", async () => {
  let seenRedirect = "";
  let calls = 0;
  const env = {
    MCP_DISPATCH_TOKEN: "test-token",
    MY_GITHUB_MCP: {
      fetch: async (req) => {
        calls++;
        seenRedirect = req.redirect;
        return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
      }
    }
  };
  await assert.rejects(
    () => getBranch(env, "tianxin1300/openmanus-v2", "main", { authorizedRepos: ["tianxin1300/openmanus-v2"] }),
    /github_mcp_redirect_rejected_http_302/
  );
  assert.equal(seenRedirect, "manual");
  assert.equal(calls, 1);
});
