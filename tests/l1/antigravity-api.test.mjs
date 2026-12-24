import test from "node:test";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import assert from "node:assert/strict";
import worker from "../../src/index.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { getProvider } from "../../src/providers/index.mjs";

const b64u = (v) =>
  Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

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
    iss: issuer,
    aud: [aud],
    sub: "user-1",
    email: "owner@example.com",
    exp: now + 300,
  });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, new TextEncoder().encode(data));
  const jwt = data + "." + Buffer.from(sig).toString("base64url");
  return { issuer, aud, pubJwk, jwt };
}

function makeMemoryTasksBinding(envRef) {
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

function makeFakeAudit() {
  return {
    idFromName: (n) => n,
    get: () => ({ fetch: async () => Response.json({ ok: true }) }),
  };
}

function jsonRpc(id, payload) {
  return Response.json({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
  });
}

test("/api/session includes configuredProviders without leaking API keys", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  const groqSecret = "secret-groq-key-01";
  const geminiSecret = "secret-gem-key-02";
  try {
    globalThis.fetch = async (url) => {
      if (String(url) === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-1", kty: "RSA" }] });
      }
      throw new Error("unexpected_fetch:" + url);
    };
    const env = {
      ...githubAppTestBindings(),
    ...githubAppTestBindings(),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2",
      GROQ_KEYS: groqSecret,
      GEMINI_KEYS: geminiSecret,
    };
    const res = await worker.fetch(
      new Request("https://app.example/api/session", { headers: { "cf-access-jwt-assertion": auth.jwt } }),
      env
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    const raw = JSON.stringify(body);
    assert.equal(raw.includes(groqSecret), false);
    assert.equal(raw.includes(geminiSecret), false);
    assert.equal(body.configuredProviders.defaultProvider, "groq");
    assert.equal(body.configuredProviders.providers.some((p) => p.provider === "gemini" && p.keyCount === 1), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("preferredProvider/preferredModel prioritizes chosen provider first while preserving 429 failover", async () => {
  const origFetch = globalThis.fetch;
  const hitHosts = [];
  try {
    globalThis.fetch = async (url) => {
      const target = String(url);
      hitHosts.push(target);
      if (target.includes("generativelanguage.googleapis.com")) {
        return new Response("ok", { status: 429, headers: { "retry-after": "0" } });
      }
      return Response.json({ choices: [{ message: { content: "fallback ok" } }] });
    };
    const router = getProvider(
      { GROQ_KEYS: "k-groq", GEMINI_KEYS: "k-gem" },
      { preferredProvider: "gemini", preferredModel: "gemini-2.5-flash", maxRetryWaitMs: 0 }
    );
    const reply = await router.complete([{ role: "user", content: "hi" }]);
    assert.equal(reply, "fallback ok");
    assert.equal(hitHosts[0].includes("generativelanguage.googleapis.com"), true);
    assert.equal(router.lastUsed.provider, "groq");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("/api/repo/files lists repository files via MY_GITHUB_MCP with allowlist and auth guards", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  try {
    globalThis.fetch = async (url) => {
      if (String(url) === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-1", kty: "RSA" }] });
      }
      throw new Error("unexpected_fetch:" + url);
    };
    const env = {
      ...githubAppTestBindings(),
    ...githubAppTestBindings(),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2",
      MCP_DISPATCH_TOKEN: "mcp-unused",
      MY_GITHUB_MCP: {
        fetch: async (req) => {
          const body = await req.json();
          const { name } = body.params;
          if (name === "get_branch") return jsonRpc(body.id, { commit: { sha: "head123" } });
          if (name === "get_commit") return jsonRpc(body.id, { commit: { tree: { sha: "tree123" } } });
          if (name === "get_tree") {
            return jsonRpc(body.id, {
              truncated: false,
              tree: [
                { type: "blob", path: "src/index.mjs", sha: "a1", size: 1200 },
                { type: "blob", path: "docs/README.md", sha: "a2", size: 300 },
              ],
            });
          }
          throw new Error("unexpected tool " + name);
        },
      },
    };
    const ok = await worker.fetch(
      new Request("https://app.example/api/repo/files?repo=tianxin1300/openmanus-v2", {
        headers: { "cf-access-jwt-assertion": auth.jwt },
      }),
      env
    );
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.headSha, "head123");
    assert.deepEqual(data.files.map((f) => f.path), ["src/index.mjs", "docs/README.md"]);

    const denied = await worker.fetch(
      new Request("https://app.example/api/repo/files?repo=tianxin1300/other-repo", {
        headers: { "cf-access-jwt-assertion": auth.jwt },
      }),
      env
    );
    assert.equal(denied.status, 403);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("/api/chat validates bounded attachments and /api/tasks returns per-user indexed history", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  const envRef = { env: null };
  try {
    let call = 0;
    globalThis.fetch = async (url) => {
      if (String(url) === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-1", kty: "RSA" }] });
      }
      call += 1;
      if (call === 1) {
        return Response.json({ choices: [{ message: { content: JSON.stringify({ kind: "work" }) } }] });
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ steps: [{ id: "add-doc", title: "新增文档" }] }) } }],
      });
    };
    const env = {
      ...githubAppTestBindings(),
    ...githubAppTestBindings(),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2",
      GROQ_KEYS: "k-groq",
      TASKS: makeMemoryTasksBinding(envRef),
      AUDIT: makeFakeAudit(),
    };
    envRef.env = env;

    const tooMany = await worker.fetch(
      new Request("https://app.example/api/chat", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": auth.jwt, "content-type": "application/json" },
        body: JSON.stringify({
          message: "hi",
          repo: "tianxin1300/openmanus-v2",
          attachments: new Array(9).fill({ kind: "file", name: "a.txt", content: "x" }),
        }),
      }),
      env
    );
    assert.equal(tooMany.status, 400);

    const created = await worker.fetch(
      new Request("https://app.example/api/chat", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": auth.jwt, "content-type": "application/json" },
        body: JSON.stringify({
          message: "在 docs 新增测试文档",
          repo: "tianxin1300/openmanus-v2",
          approvalMode: "direct_approve",
          attachments: [{ kind: "file", name: "note.txt", content: "hello context" }],
        }),
      }),
      env
    );
    assert.equal(created.status, 202);
    const createdBody = await created.json();

    const listRes = await worker.fetch(
      new Request("https://app.example/api/tasks?repo=tianxin1300/openmanus-v2", {
        headers: { "cf-access-jwt-assertion": auth.jwt },
      }),
      env
    );
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.tasks.length, 1);
    assert.equal(listBody.tasks[0].taskId, createdBody.taskId);
    assert.equal(listBody.tasks[0].status, "CONTEXT_BOUND");
  } finally {
    globalThis.fetch = origFetch;
  }
});

import { AuditRecord } from "../../src/audit/audit-record.mjs";

function makeMemoryAuditBinding() {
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
            },
          };
          objects.set(name, state);
        }
        return new AuditRecord(state).fetch(req);
      },
    }),
  };
}

test("task meta mutations (rename, pin, unread, archive, plugins), duplicate, and move persist cleanly", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  const envRef = { env: null };
  try {
    let call = 0;
    globalThis.fetch = async (url) => {
      if (String(url) === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-1", kty: "RSA" }] });
      }
      call += 1;
      return Response.json({
        choices: [{ message: { content: JSON.stringify(call === 1 ? { kind: "work" } : { steps: [{ id: "step-1", title: "Step 1" }] }) } }],
      });
    };
    const env = {
      ...githubAppTestBindings(),
    ...githubAppTestBindings(),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2,tianxin1300/second-repo",
      GROQ_KEYS: "k-groq",
      TASKS: makeMemoryTasksBinding(envRef),
      AUDIT: makeMemoryAuditBinding(),
    };
    envRef.env = env;

    const createdRes = await worker.fetch(new Request("https://app.example/api/chat", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": auth.jwt, "content-type": "application/json" },
      body: JSON.stringify({ message: "在 docs 新增测试文件", repo: "tianxin1300/openmanus-v2" }),
    }), env);
    assert.equal(createdRes.status, 202);
    const { taskId } = await createdRes.json();

    const patchRes = await worker.fetch(new Request("https://app.example/api/tasks/" + taskId + "?repo=" + encodeURIComponent("tianxin1300/openmanus-v2"), {
      method: "PATCH",
      headers: { "cf-access-jwt-assertion": auth.jwt, "content-type": "application/json" },
      body: JSON.stringify({ customTitle: "重命名标题", pinned: true, unread: true, archived: false, enabledPlugins: ["get_file"] }),
    }), env);
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.summary.customTitle, "重命名标题");
    assert.equal(patched.summary.pinned, true);
    assert.equal(patched.summary.unread, true);
    assert.deepEqual(patched.summary.enabledPlugins, ["get_file"]);

    const logsRes = await worker.fetch(new Request("https://app.example/api/tasks/" + taskId + "/logs?repo=" + encodeURIComponent("tianxin1300/openmanus-v2"), {
      headers: { "cf-access-jwt-assertion": auth.jwt },
    }), env);
    assert.equal(logsRes.status, 200);
    const logsBody = await logsRes.json();
    assert.equal(logsBody.logs.some((l) => l.type === "task.received"), true);

    const dupRes = await worker.fetch(new Request("https://app.example/api/tasks/" + taskId + "/duplicate?repo=" + encodeURIComponent("tianxin1300/openmanus-v2"), {
      method: "POST",
      headers: { "cf-access-jwt-assertion": auth.jwt },
      body: "{}",
    }), env);
    assert.equal(dupRes.status, 201);
    const dupBody = await dupRes.json();
    assert.match(dupBody.summary.customTitle, /副本/);

    const moveRes = await worker.fetch(new Request("https://app.example/api/tasks/" + taskId + "/move?repo=" + encodeURIComponent("tianxin1300/openmanus-v2"), {
      method: "POST",
      headers: { "cf-access-jwt-assertion": auth.jwt, "content-type": "application/json" },
      body: JSON.stringify({ targetRepo: "tianxin1300/second-repo" }),
    }), env);
    assert.equal(moveRes.status, 200);
    const allList = await (await worker.fetch(new Request("https://app.example/api/tasks", {
      headers: { "cf-access-jwt-assertion": auth.jwt },
    }), env)).json();
    assert.equal(allList.tasks.some((t) => t.taskId === taskId && t.repo === "tianxin1300/second-repo"), true);
    assert.equal(allList.tasks.some((t) => t.taskId === taskId && t.repo === "tianxin1300/openmanus-v2"), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("/api/plugins, /api/repo/file, /api/runtime/status, and live /api/tasks/:id/deploy return real MCP & Version ID payloads", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  const envRef = { env: null };
  try {
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-1", kty: "RSA" }] });
      }
      if (target.endsWith("/assets-upload-session")) {
        return Response.json({ success: true, result: { jwt: "assets-jwt-1", buckets: [] } });
      }
      if (target.endsWith("/workers/scripts/openmanus-v2") && init?.method === "PUT") {
        return Response.json({ success: true, result: { id: "openmanus-v2" } });
      }
      if (target.endsWith("/deployments")) {
        return Response.json({
          success: true,
          result: { deployments: [{ created_on: "2026-12-23T12:00:00Z", versions: [{ version_id: "ver-uuid-9999" }] }] },
        });
      }
      throw new Error("unexpected_fetch:" + target);
    };
    const env = {
      ...githubAppTestBindings(),
    ...githubAppTestBindings(),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2",
      CF_ACCOUNT_ID: "acct-1",
      CF_WORKER_NAME: "openmanus-v2",
      CLOUDFLARE_API_TOKEN: "cf-token-unused",
      MCP_DISPATCH_TOKEN: "mcp-unused",
      TASKS: makeMemoryTasksBinding(envRef),
      AUDIT: makeMemoryAuditBinding(),
      MY_GITHUB_MCP: {
        fetch: async (req) => {
          const body = await req.json();
          if (body.method === "tools/list") {
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "get_file", description: "Read file" }] } });
          }
          const { name, arguments: a } = body.params;
          if (name === "get_branch") return jsonRpc(body.id, { commit: { sha: "main-sha-1" } });
          if (name === "get_commit") return jsonRpc(body.id, { commit: { tree: { sha: "tree-sha-1" } } });
          if (name === "get_tree") {
            return jsonRpc(body.id, {
              truncated: false,
              tree: [
                { type: "blob", path: "src/index.mjs", sha: "b1", size: 100 },
                { type: "blob", path: "frontend/index.html", sha: "b2", size: 80 },
              ],
            });
          }
          if (name === "get_file") {
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "content of " + a.path }] } });
          }
          throw new Error("unexpected mcp call");
        },
      },
    };
    envRef.env = env;

    const pluginsRes = await worker.fetch(new Request("https://app.example/api/plugins", { headers: { "cf-access-jwt-assertion": auth.jwt } }), env);
    assert.equal(pluginsRes.status, 200);
    const pluginsBody = await pluginsRes.json();
    assert.equal(pluginsBody.mcp.connected, true);
    assert.equal(pluginsBody.mcp.tools[0].name, "get_file");

    const fileRes = await worker.fetch(new Request("https://app.example/api/repo/file?repo=tianxin1300/openmanus-v2&path=src/index.mjs", { headers: { "cf-access-jwt-assertion": auth.jwt } }), env);
    assert.equal(fileRes.status, 200);
    assert.equal((await fileRes.json()).content, "content of src/index.mjs");

    const rtRes = await worker.fetch(new Request("https://app.example/api/runtime/status", { headers: { "cf-access-jwt-assertion": auth.jwt } }), env);
    assert.equal(rtRes.status, 200);
    assert.equal((await rtRes.json()).versionId, "ver-uuid-9999");

    const { createTaskRecord } = await import("../../src/workflow/task-store.mjs");
    await createTaskRecord(env, {
      taskId: "deploy-task-1",
      userId: "user-1",
      repo: "tianxin1300/openmanus-v2",
      correlationId: "c-1",
      status: "DELIVERED",
      version: 1,
      mergeSha: "m".repeat(40),
      needsDeploy: true,
    });
    const depRes = await worker.fetch(new Request("https://app.example/api/tasks/deploy-task-1/deploy?repo=tianxin1300/openmanus-v2", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": auth.jwt },
      body: "{}",
    }), env);
    assert.equal(depRes.status, 200);
    const depBody = await depRes.json();
    assert.equal(depBody.deployed, true);
    assert.equal(depBody.versionId, "ver-uuid-9999");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("/api/chat falls back to a full chat completion when classifier omits reply", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  try {
    let call = 0;
    globalThis.fetch = async (url) => {
      if (String(url) === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-1", kty: "RSA" }] });
      }
      call += 1;
      return Response.json({
        choices: [{ message: { content: call === 1 ? JSON.stringify({ kind: "chat" }) : "指数退避说明：\n\n```js\nconst delay = ms * 2 ** n;\n```\n调用 `sleep(delay)`。" } }],
      });
    };
    const env = {
      ...githubAppTestBindings(),
    ...githubAppTestBindings(),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2",
      GROQ_KEYS: "k-groq",
      AUDIT: makeMemoryAuditBinding(),
    };
    const res = await worker.fetch(new Request("https://app.example/api/chat", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": auth.jwt, "content-type": "application/json" },
      body: JSON.stringify({ message: "什么是指数退避", repo: "tianxin1300/openmanus-v2" }),
    }), env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.kind, "chat");
    assert.match(body.reply, /const delay = ms/);
  } finally {
    globalThis.fetch = origFetch;
  }
});
