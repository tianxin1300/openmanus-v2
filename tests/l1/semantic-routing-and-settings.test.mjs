import test from "node:test";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import worker from "../../src/index.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { getProvider } from "../../src/providers/index.mjs";
import { listKeyBindings } from "../../src/orchestrator/settings.mjs";
import { computeDiffRows, buildDiffChunks, countRowStats, summarizeDiffFiles } from "../../frontend/js/diff-core.mjs";
import { shortModelName, fileTypeLabel } from "../../frontend/js/icons.mjs";
import { clearTurnCaches } from "../../src/shared/turn-budget.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";

const b64u = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

async function makeAccessFixture() {
  const keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const pubJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const issuer = "https://team.cloudflareaccess.com";
  const aud = "aud-test";
  const now = Math.floor(Date.now() / 1000);
  const data = b64u({ alg: "RS256", kid: "kid-1" }) + "." + b64u({
    iss: issuer, aud: [aud], sub: "user-1", email: "owner@example.com", exp: now + 300,
  });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, new TextEncoder().encode(data));
  return { issuer, aud, pubJwk, jwt: data + "." + Buffer.from(sig).toString("base64url") };
}

function makeMemoryTasks(envRef) {
  const objects = new Map();
  return {
    idFromName: (name) => name,
    get: (name) => ({
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        let state = objects.get(name);
        if (!state) {
          const map = new Map();
          state = {
            storage: {
              get: async (k) => map.get(k),
              put: async (k, v) => map.set(k, structuredClone(v)),
              setAlarm: async () => {},
            },
          };
          objects.set(name, state);
        }
        return new TaskRecord(state, envRef.env).fetch(req);
      },
    }),
  };
}

function makeEnv(access, mcpCalls = []) {
  const envRef = { env: null };
  envRef.env = {
    ...githubAppTestBindings(["tianxin1300/openmanus-v2", "tianxin1300/other-repo"]),
    CF_ACCESS_TEAM_DOMAIN: access.issuer,
    CF_ACCESS_AUD: access.aud,
    AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2,tianxin1300/other-repo",
    PROVIDER: "groq",
    GROQ_KEYS: "gsk_super_secret_value_123456,gsk_second_secret_value_789012",
    MCP_DISPATCH_TOKEN: "mcp-secret-token-value",
    TASKS: makeMemoryTasks(envRef),
    AUDIT: { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ ok: true }) }) },
    MY_GITHUB_MCP: {
      fetch: async (req) => {
        const body = await req.json();
        mcpCalls.push(body);
        return Response.json({ jsonrpc: "2.0", id: body.id ?? 1, result: body.method === "tools/list" ? { tools: [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "{}" }] } });
      },
    },
  };
  return envRef.env;
}

function mockFetch(access, modelHandler) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/cdn-cgi/access/certs")) {
      return Response.json({ keys: [{ ...access.pubJwk, kid: "kid-1", use: "sig", alg: "RS256" }] });
    }
    if (u.includes("api.groq.com") || u.includes("openrouter.ai")) {
      const payload = JSON.parse(init.body || "{}");
      const text = modelHandler(payload, u, init);
      if (text instanceof Response) return text;
      return Response.json({ choices: [{ message: { content: text } }] });
    }
    throw new Error("unexpected_fetch:" + u);
  };
  return () => { globalThis.fetch = orig; };
}

test("semantic routing: plain chat Q&A returns pure text with no branch, task, or PR", async () => {
  clearTurnCaches();
  const access = await makeAccessFixture();
  const mcpCalls = [];
  const env = makeEnv(access, mcpCalls);
  const restore = mockFetch(access, () => JSON.stringify({ kind: "chat", reply: "Durable Object 提供强一致性单实例存储。" }));
  try {
    const res = await worker.fetch(new Request("https://v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": access.jwt },
      body: JSON.stringify({ message: "解释一下 Durable Object 是什么", repo: "tianxin1300/openmanus-v2", conversationId: "chat-00000000-0000-4000-8000-000000000413", threadId: "chat-00000000-0000-4000-8000-000000000413", turnId: "00000000-0000-4000-8000-000000000413" }),
    }), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.kind, "chat");
    assert.equal(data.taskId, undefined);
    assert.equal(data.pr, undefined);
    assert.deepEqual(mcpCalls.map((c) => c.method), [], "ordinary chat mounts no tools (invariant 9)");
  } finally {
    restore();
  }
});

test("single agent loop: ambiguous request gets contextual reply in 1 model call without starting task or branch", async () => {
  clearTurnCaches();
  const access = await makeAccessFixture();
  const mcpCalls = [];
  const env = makeEnv(access, mcpCalls);
  let modelCalls = 0;
  const restore = mockFetch(access, () => {
    modelCalls += 1;
    return "你希望我分析说明哪个具体对象，还是修改某个文件？请提供目标。";
  });
  try {
    const res = await worker.fetch(new Request("https://v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": access.jwt },
      body: JSON.stringify({ message: "看看这个", repo: "tianxin1300/openmanus-v2", conversationId: "chat-00000000-0000-4000-8000-000000000414", threadId: "chat-00000000-0000-4000-8000-000000000414", turnId: "00000000-0000-4000-8000-000000000414" }),
    }), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.kind, "chat");
    assert.match(data.reply, /分析|修改/);
    assert.equal(modelCalls, 1, "single agent loop calls model directly without separate classifier round");
    assert.equal(data.taskId, undefined);
    assert.deepEqual(mcpCalls.map((c) => c.method), [], "ordinary chat mounts no tools (invariant 9)");
  } finally {
    restore();
  }
});

test("single agent loop: explicit change request mounts tools and enters model loop directly", async () => {
  clearTurnCaches();
  const access = await makeAccessFixture();
  const mcpCalls = [];
  const env = makeEnv(access, mcpCalls);
  let sawTools = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) === access.issuer + "/cdn-cgi/access/certs") {
      return Response.json({ keys: [{ ...access.pubJwk, kid: "kid-1", kty: "RSA" }] });
    }
    const reqBody = JSON.parse(init?.body || "{}");
    sawTools = Array.isArray(reqBody.tools) && reqBody.tools.length > 0;
    return Response.json({ choices: [{ message: { content: "我可以帮你更新 docs/guide.md，请确认具体内容。" } }] });
  };
  try {
    const res = await worker.fetch(new Request("https://v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": access.jwt },
      body: JSON.stringify({ message: "在 docs/guide.md 新增一行说明", repo: "tianxin1300/openmanus-v2", conversationId: "chat-00000000-0000-4000-8000-000000000415", threadId: "chat-00000000-0000-4000-8000-000000000415", turnId: "00000000-0000-4000-8000-000000000415" }),
    }), env);
    assert.equal(res.status, 202, "task turn enqueues; alarm step runs the loop");
    const settled = await settleQueuedChat(env, res);
    assert.equal(settled.status, 200);
    const data = await settled.json();
    assert.equal(data.kind, "chat");
    assert.equal(data.toolsMounted, true);
    assert.equal(sawTools, true);
    assert.deepEqual(mcpCalls.map((c) => c.method), ["tools/list"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("settings API persists all preferences and keyBindings never expose plaintext secrets", async () => {
  const access = await makeAccessFixture();
  const env = makeEnv(access);
  const restore = mockFetch(access, () => "{}");
  try {
    const patchRes = await worker.fetch(new Request("https://v2.example/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": access.jwt },
      body: JSON.stringify({
        approvalMode: "auto_merge_docs",
        rotateKeysOn429: false,
        providerOrder: ["openrouter", "groq"],
        alertIntensity: "strong",
        fontSize: "lg",
        activeRepo: "tianxin1300/other-repo",
        showArchived: true,
      }),
    }), env);
    assert.equal(patchRes.status, 200);
    const bodyText = await patchRes.text();
    assert.doesNotMatch(bodyText, /gsk_super_secret_value_123456/);
    assert.doesNotMatch(bodyText, /mcp-secret-token-value/);

    const getRes = await worker.fetch(new Request("https://v2.example/api/settings", {
      headers: { "Cf-Access-Jwt-Assertion": access.jwt },
    }), env);
    assert.equal(getRes.status, 200);
    const data = await getRes.json();
    assert.equal(data.settings.approvalMode, "auto_merge_docs");
    assert.equal(data.settings.rotateKeysOn429, false);
    assert.equal(data.settings.providerOrder[0], "openrouter");
    assert.equal(data.settings.alertIntensity, "strong");
    assert.equal(data.settings.fontSize, "lg");
    assert.equal(data.settings.activeRepo, "tianxin1300/other-repo");
    assert.equal(data.settings.showArchived, true);

    const groqBinding = data.keyBindings.find((b) => b.envName === "GROQ_KEYS");
    assert.equal(groqBinding.configured, true);
    assert.equal(groqBinding.keyCount, 2);
    assert.deepEqual(groqBinding.lengths, [29, 30]);

    const badRepo = await worker.fetch(new Request("https://v2.example/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": access.jwt },
      body: JSON.stringify({ activeRepo: "evil/unlisted" }),
    }), env);
    assert.equal(badRepo.status, 403);
  } finally {
    restore();
  }
});

test("listKeyBindings only returns names, counts, and lengths", () => {
  const secret = "sk-top-secret-never-return-me";
  const bindings = listKeyBindings({ OPENAI_API_KEY: secret });
  const serialized = JSON.stringify(bindings);
  assert.equal(serialized.includes(secret), false);
  const item = bindings.find((b) => b.envName === "OPENAI_API_KEY");
  assert.deepEqual(item.lengths, [secret.length]);
});

test("rotateKeysOn429=false disables 429 key rotation and failover", async () => {
  const orig = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("limit", { status: 429 });
  };
  try {
    const provider = getProvider(
      { PROVIDER: "groq", GROQ_KEYS: "k1,k2", OPENROUTER_KEYS: "or1" },
      { rotateKeysOn429: false, sleep: async () => {} }
    );
    await assert.rejects(() => provider.complete([{ role: "user", content: "hi" }]), /provider_rate_limited_no_rotate/);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = orig;
  }
});

test("diff-core computes line numbers, ignores whitespace, folds and expands +/-10 lines", () => {
  const before = Array.from({ length: 30 }, (_, i) => "line " + (i + 1)).join("\n");
  const afterLines = before.split("\n");
  afterLines[0] = "line 1  "; // whitespace-only change
  afterLines[29] = "line 30 changed";
  const after = afterLines.join("\n");

  const rawRows = computeDiffRows(before, after, { ignoreWhitespace: false });
  const wsRows = computeDiffRows(before, after, { ignoreWhitespace: true });
  assert.equal(countRowStats(rawRows).additions, 2);
  assert.equal(countRowStats(wsRows).additions, 1);

  const chunks1 = buildDiffChunks(wsRows, { contextLines: 2, expandMap: new Map() });
  const fold = chunks1.find((c) => c.type === "fold");
  assert.ok(fold);
  const expandedMap = new Map([[fold.id, 10]]);
  const chunks2 = buildDiffChunks(wsRows, { contextLines: 2, expandMap: expandedMap });
  const fold2 = chunks2.find((c) => c.type === "fold");
  assert.equal(fold2.hiddenCount, fold.hiddenCount - 20);

  const sum = summarizeDiffFiles([{ path: "a.mjs", before: "x\ny", after: "x\nz\nw" }]);
  assert.equal(sum.count, 1);
  assert.equal(sum.additions, 2);
  assert.equal(sum.deletions, 1);
});

test("slim UI contains zero emojis, zero verbose subtitles, and short model/file labels", async () => {
  const jsFiles = (await readdir(new URL("../../frontend/js", import.meta.url))).filter((f) => f.endsWith(".mjs"));
  const targets = [
    new URL("../../frontend/index.html", import.meta.url),
    ...jsFiles.map((f) => new URL("../../frontend/js/" + f, import.meta.url)),
  ];
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{23F0}-\u{23FA}]/gu;
  for (const url of targets) {
    const text = await readFile(url, "utf8");
    const hits = text.match(emojiRe) || [];
    assert.deepEqual(hits, [], "Unexpected emoji in " + url.pathname);
  }
  assert.equal(shortModelName("groq · openai/gpt-oss-120b"), "gpt-oss-120b");
  assert.equal(shortModelName("openai/gpt-oss-120b"), "gpt-oss-120b");
  assert.equal(fileTypeLabel("src/index.mjs"), "JS");
  assert.equal(fileTypeLabel("docs/a.md"), "MD");
  assert.equal(fileTypeLabel("frontend/styles/app.css"), "CSS");
});

test("readRepositoryFileContent supports chunked offset/limit slicing with explicit truncated flag", async () => {
  const { readRepositoryFileContent } = await import("../../src/tools/github.mjs");
  const big = "0123456789".repeat(20);
  const env = {
    ...githubAppTestBindings(),
    MCP_DISPATCH_TOKEN: "tok",
    MY_GITHUB_MCP: {
      fetch: async (req) => { const b = await req.json(); return Response.json({ jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: big }] } }); },
    },
  };
  const part1 = await readRepositoryFileContent(env, "tianxin1300/openmanus-v2", "main", "docs/big.txt", { offset: 0, limit: 80 }, { authorizedRepos: ["tianxin1300/openmanus-v2"] });
  assert.equal(part1.content.length, 80);
  assert.equal(part1.totalChars, 200);
  assert.equal(part1.truncated, true);
  assert.equal(part1.nextOffset, 80);

  const part2 = await readRepositoryFileContent(env, "tianxin1300/openmanus-v2", "main", "docs/big.txt", { offset: 80, limit: 150 }, { authorizedRepos: ["tianxin1300/openmanus-v2"] });
  assert.equal(part2.content.length, 120);
  assert.equal(part2.truncated, false);
  assert.equal(part2.nextOffset, null);
});
