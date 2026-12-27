import test from "node:test";
import assert from "node:assert/strict";
import { authenticate } from "../../src/identity/access.mjs";
import { handleChat } from "../../src/orchestrator/entry.mjs";

const ISSUER = "https://juheti-open-pages.cloudflareaccess.com";
const AUD = "aud-fixture-v2";
const KID = "kid-v2-test";

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function makeKeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: KID, kty: "RSA" };
  return { privateKey: pair.privateKey, publicJwk };
}

async function signJwt(privateKey, claims, headerOverrides = {}) {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID, ...headerOverrides }));
  const payload = b64url(JSON.stringify(claims));
  const data = new TextEncoder().encode(header + "." + payload);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, data);
  return header + "." + payload + "." + b64url(sig);
}

async function withJwks(jwk, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), ISSUER + "/cdn-cgi/access/certs");
    return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try { await fn(); } finally { globalThis.fetch = orig; }
}

const env = { CF_ACCESS_TEAM_DOMAIN: ISSUER, CF_ACCESS_AUD: AUD, AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2" };
const reqWith = (jwt) => new Request("https://openmanus-v2.example/api/session", {
  headers: jwt ? { "cf-access-jwt-assertion": jwt } : {}
});

test("authenticate preserves user sub principal path after strict RS256 verification", async () => {
  const { privateKey, publicJwk } = await makeKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const jwt = await signJwt(privateKey, { iss: ISSUER, aud: [AUD], sub: "user-123", email: "owner@example.com", exp: now + 300 });
  await withJwks(publicJwk, async () => {
    const p = await authenticate(reqWith(jwt), env);
    assert.deepEqual(p, {
      userId: "user-123",
      email: "owner@example.com",
      actorId: "user-123",
      actorType: "user",
      authnMethod: "cloudflare-access"
    });
  });
});

test("authenticate maps verified Access Service Token common_name to service principal", async () => {
  const { privateKey, publicJwk } = await makeKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const jwt = await signJwt(privateKey, { iss: ISSUER, aud: [AUD], common_name: "svc-openmanus-v2.access", exp: now + 300 });
  await withJwks(publicJwk, async () => {
    const p = await authenticate(reqWith(jwt), env);
    assert.deepEqual(p, {
      userId: "service:svc-openmanus-v2.access",
      email: null,
      actorId: "service:svc-openmanus-v2.access",
      actorType: "service",
      serviceTokenName: "svc-openmanus-v2.access",
      authnMethod: "cloudflare-access-service-token"
    });
  });
});

test("Access service-token common_name takes precedence over its UUID sub claim", async () => {
  const { privateKey, publicJwk } = await makeKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const jwt = await signJwt(privateKey, { iss: ISSUER, aud: [AUD], sub: "9b3a7218-cc26-4f74-843a-35241456665b", common_name: "openmanus-runner", exp: now + 300 });
  await withJwks(publicJwk, async () => {
    const principal = await authenticate(reqWith(jwt), env);
    assert.equal(principal.actorType, "service");
    assert.equal(principal.serviceTokenName, "openmanus-runner");
  });
});

test("authenticate rejects invalid signature, wrong aud/iss, expired token, and missing sub/common_name", async () => {
  const good = await makeKeyPair();
  const other = await makeKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    await signJwt(other.privateKey, { iss: ISSUER, aud: [AUD], common_name: "svc-a", exp: now + 300 }),
    await signJwt(good.privateKey, { iss: ISSUER, aud: ["wrong-aud"], common_name: "svc-a", exp: now + 300 }),
    await signJwt(good.privateKey, { iss: "https://other.cloudflareaccess.com", aud: [AUD], common_name: "svc-a", exp: now + 300 }),
    await signJwt(good.privateKey, { iss: ISSUER, aud: [AUD], common_name: "svc-a", exp: now - 10 }),
    await signJwt(good.privateKey, { iss: ISSUER, aud: [AUD], exp: now + 300 }),
    await signJwt(good.privateKey, { iss: ISSUER, aud: [AUD], common_name: "  ", exp: now + 300 }),
    await signJwt(good.privateKey, { iss: ISSUER, aud: [AUD], common_name: "svc\nbreak", exp: now + 300 }),
    ""
  ];
  await withJwks(good.publicJwk, async () => {
    for (const token of cases) {
      assert.equal(await authenticate(reqWith(token), env), null);
    }
  });
});

test("service principal remains restricted to AUTH_ALLOWED_REPOS when creating tasks", async () => {
  const serviceUser = {
    userId: "service:svc-openmanus-v2.access",
    email: null,
    actorId: "service:svc-openmanus-v2.access",
    actorType: "service",
    authnMethod: "cloudflare-access-service-token"
  };
  const fakeAudit = { idFromName: (k) => k, get: () => ({ fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 201 }) }) };
  const fakeEnv = {
    ...env,
    PROVIDER: "groq",
    AI_API_KEY: "test-key",
    TASKS: {},
    AUDIT: fakeAudit
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ intent: "work", confidence: 0.95, missingSlots: [] }) } }] }), { status: 200 });
  try {
    const res = await handleChat(new Request("https://openmanus-v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Add a small test file", repo: "tianxin1300/not-allowed-repo" })
    }), fakeEnv, serviceUser);
    assert.equal(res.status, 403, await res.clone().text());
    assert.deepEqual(await res.json(), { error: "human_user_required", message: "只有已登录用户可以使用 GitHub App 仓库授权。" });
  } finally {
    globalThis.fetch = origFetch;
  }
});