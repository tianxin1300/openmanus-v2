import test from "node:test";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import assert from "node:assert/strict";
import { getProvider } from "../../src/providers/index.mjs";
import { parseModelJson, redactAllSecrets } from "../../src/providers/keys.mjs";
import worker, { safeErrorMessage } from "../../src/index.mjs";

const enc = new TextEncoder();
const b64u = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function signJwt(privateKey, claims, kid = "kid-1") {
  const header = b64u(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid })));
  const payload = b64u(enc.encode(JSON.stringify(claims)));
  const input = header + "." + payload;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, enc.encode(input));
  return input + "." + b64u(sig);
}

test("429 rotates to the next key in the same provider and respects Retry-After", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const waits = [];
  try {
    globalThis.fetch = async (url, init) => {
      const auth = init.headers?.authorization || "";
      calls.push({ url, auth });
      if (auth === "Bearer groq-key-1") {
        return new Response("rate limited", { status: 429, headers: { "Retry-After": "2" } });
      }
      return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
    };
    const provider = getProvider(
      { PROVIDER: "groq", GROQ_KEYS: "groq-key-1,groq-key-2" },
      { sleep: async (ms) => { waits.push(ms); } }
    );
    const out = await provider.complete([{ role: "user", content: "hi" }]);
    assert.equal(out, '{"ok":true}');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].auth, "Bearer groq-key-1");
    assert.equal(calls[1].auth, "Bearer groq-key-2");
    assert.deepEqual(waits, [2000]);
    assert.deepEqual(provider.lastUsed, { provider: "groq", model: "openai/gpt-oss-120b" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("when all keys of the primary provider return 429, router automatically fails over to next provider", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const waits = [];
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, auth: init.headers?.authorization || init.headers?.["x-goog-api-key"] || "" });
      if (String(url).includes("api.groq.com")) {
        return new Response("too many", { status: 429, headers: { "Retry-After": "1" } });
      }
      if (String(url).includes("openrouter.ai")) {
        return Response.json({ choices: [{ message: { content: '{"from":"openrouter"}' } }] });
      }
      return new Response("unexpected", { status: 500 });
    };
    const provider = getProvider(
      { PROVIDER: "groq", GROQ_KEYS: "g1,g2", OPENROUTER_KEYS: "or-key-1" },
      { sleep: async (ms) => { waits.push(ms); } }
    );
    const out = await provider.complete([{ role: "user", content: "hi" }]);
    assert.equal(out, '{"from":"openrouter"}');
    // Cross-provider round-robin: one groq attempt, then openrouter succeeds
    // instead of burning the budget on groq key 2 first.
    assert.equal(calls.filter((c) => c.url.includes("api.groq.com")).length, 1);
    assert.equal(calls.some((c) => c.url.includes("openrouter.ai")), true);
    assert.deepEqual(waits, [1000]);
    assert.equal(provider.lastUsed.provider, "openrouter");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Retry-After is bounded and provider_all_unavailable lists each provider status without leaking secrets", async () => {
  const originalFetch = globalThis.fetch;
  const waits = [];
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes("api.groq.com")) {
        return new Response("echo groq-secret-canary", { status: 429, headers: { "Retry-After": "999" } });
      }
      return new Response("echo or-secret-canary", { status: 503 });
    };
    const env = {
      ...githubAppTestBindings(),
      PROVIDER: "groq",
      GROQ_KEYS: "groq-secret-canary",
      OPENROUTER_KEYS: "or-secret-canary",
    };
    const provider = getProvider(env, { maxRetryWaitMs: 3000, sleep: async (ms) => { waits.push(ms); } });
    await assert.rejects(
      () => provider.complete([{ role: "user", content: "hi" }]),
      (err) => {
        assert.equal(err.code, "provider_all_unavailable");
        assert.ok(err.attemptCount >= 2, 'attemptCount=' + err.attemptCount);
        assert.match(err.detail, /groq=429/);
        assert.match(err.message, /^provider_all_unavailable:/);
        assert.match(err.message, /groq=429/);
        assert.match(err.message, /openrouter=503/);
        assert.equal(err.message.includes("groq-secret-canary"), false);
        assert.equal(err.message.includes("or-secret-canary"), false);
        return true;
      }
    );
    assert.equal(waits[0], 3000);
    assert.equal(
      redactAllSecrets("leaked groq-secret-canary and or-secret-canary", env),
      "leaked [redacted] and [redacted]"
    );
    const safe = safeErrorMessage(new Error("err or-secret-canary"), env);
    assert.equal(safe.includes("or-secret-canary"), false);
    assert.match(safe, /系统未能完成当前操作/);
    assert.match(safeErrorMessage(Object.assign(new Error("provider_all_unavailable:groq=429"), { code: "provider_all_unavailable", attemptCount: 2 }), env), /已尝试 2 次/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parseModelJson accepts raw JSON and markdown-fenced JSON", () => {
  assert.deepEqual(parseModelJson('{"kind":"work"}'), { kind: "work" });
  assert.deepEqual(parseModelJson('```json\n{"steps":[{"id":"a","title":"A"}]}\n```'), {
    steps: [{ id: "a", title: "A" }],
  });
});

test("/api/session returns allowedRepos for both email user login and Service Token principals", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const keyPair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"]
    );
    const pubJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const issuer = "https://team.cloudflareaccess.com";
    const aud = "aud-test";
    const now = Math.floor(Date.now() / 1000);
    const env = {
      ...githubAppTestBindings(["tianxin1300/openmanus-v2"]),
      CF_ACCESS_TEAM_DOMAIN: issuer,
      CF_ACCESS_AUD: aud,
      AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2",
      ASSETS: { fetch: async () => new Response("ok") },
    };
    globalThis.fetch = async (url) => {
      if (String(url) === issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...pubJwk, kid: "kid-1", kty: "RSA" }] });
      }
      throw new Error("unexpected_fetch:" + url);
    };

    const emailJwt = await signJwt(keyPair.privateKey, {
      iss: issuer,
      aud: [aud],
      sub: "user-email-1",
      email: "owner@example.com",
      exp: now + 300,
    });
    const emailRes = await worker.fetch(
      new Request("https://v2.example/api/session", { headers: { "cf-access-jwt-assertion": emailJwt } }),
      env
    );
    assert.equal(emailRes.status, 200);
    const emailBody = await emailRes.json();
    assert.equal(emailBody.user.email, "owner@example.com");
    assert.deepEqual(emailBody.allowedRepos, ["tianxin1300/openmanus-v2"]);

    const svcJwt = await signJwt(keyPair.privateKey, {
      iss: issuer,
      aud: [aud],
      common_name: "svc-1.access",
      exp: now + 300,
    });
    const svcRes = await worker.fetch(
      new Request("https://v2.example/api/session", { headers: { "cf-access-jwt-assertion": svcJwt } }),
      env
    );
    assert.equal(svcRes.status, 200);
    const svcBody = await svcRes.json();
    assert.equal(svcBody.user.email, null);
    assert.deepEqual(svcBody.allowedRepos, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("dead model ids are removed from candidates and 410 negative-caches the model", async () => {
  const { MODEL_CANDIDATES } = await import("../../src/providers/index.mjs");
  const { clearProviderNegativeCache } = await import("../../src/providers/router.mjs");
  assert.equal(MODEL_CANDIDATES.gemini.includes("gemini-2.5-flash"), false);
  assert.equal(MODEL_CANDIDATES.gemini.includes("gemini-2.0-flash"), false);
  assert.equal(MODEL_CANDIDATES.nvidia.includes("meta/llama-3.3-70b-instruct"), false);
  assert.equal(MODEL_CANDIDATES.openrouter[0].endsWith(":free"), false);
  clearProviderNegativeCache();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async () => { calls += 1; return new Response("gone", { status: 410 }); };
    const env = { PROVIDER: "nvidia", NVIDIA_KEYS: "nv-key-1" };
    await assert.rejects(() => getProvider(env, { sleep: async () => {} }).complete([{ role: "user", content: "hi" }]),
      (err) => err.code === "provider_all_unavailable" && err.attemptCount >= 1);
    const firstRoundCalls = calls;
    await assert.rejects(() => getProvider(env, { sleep: async () => {} }).complete([{ role: "user", content: "hi" }]));
    assert.equal(calls, firstRoundCalls, "410 models are not re-probed next round");
  } finally {
    globalThis.fetch = originalFetch;
    clearProviderNegativeCache();
  }
});

test("gemini thought signature is captured and echoed in tool history", async () => {
  const { normalizeGeminiToolCalls } = await import("../../src/providers/tools-support.mjs");
  const calls = normalizeGeminiToolCalls({ content: { parts: [{ functionCall: { name: "workspace_exec", args: { commands: ["git status"] } }, thoughtSignature: "sig-123" }] } });
  assert.equal(calls[0].thought_signature, "sig-123");
});
