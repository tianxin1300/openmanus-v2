import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import mcpWorker from "../../integrations/my-github-mcp/worker.js";
import { signAuthorizedMcpContext } from "../../src/tools/blob-upload-signing.mjs";
import { classifyMcpTool, HIGH_IMPACT_WRITE_TOOLS } from "../../src/tools/mcp-catalog.mjs";

const KEY = "direct-main-test-key";
const REPO = "tianxin1300/openmanus-v2";
const USER = "operator-user";
const TASK = { userId: USER, taskId: "task-direct-12345678", repo: REPO };
const ORIGINAL = "1".repeat(40);
const ORIGINAL_TREE = "2".repeat(40);
const BLOB = "3".repeat(40);
const NEW_TREE = "4".repeat(40);
const FAILED_COMMIT = "5".repeat(40);
const RECOVERY_COMMIT = "6".repeat(40);

function namespace() {
  const consumed = new Set();
  return {
    idFromName: value => value,
    get: id => ({
      fetch: async (_url, init) => {
        const payload = JSON.parse(init.body);
        if (payload.action !== "consume_nonce") return Response.json({ ok: false });
        if (consumed.has(id)) return Response.json({ ok: false, error: "signed_nonce_replayed" });
        consumed.add(id);
        return Response.json({ ok: true });
      },
    }),
  };
}

async function requestFor(name, args, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(KEY), "HKDF", false, ["deriveKey"]);
  const aes = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("openmanus-blob-installation-token-v1"), info: new TextEncoder().encode("my-github-mcp-context-token") },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt"],
  );
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, new TextEncoder().encode("installation-token")));
  const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])])) : value;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
    JSON.stringify(normalize({ name, arguments: args })),
  )));
  const context = {
    aud: "my-github-mcp", user: USER, task_id: TASK.taskId, repo: REPO, operation: name,
    installation_id: "12345",
    installation_token_ciphertext: Buffer.from(encrypted).toString("base64url"),
    installation_token_iv: Buffer.from(iv).toString("base64url"),
    request_id: randomUUID(), nonce: randomUUID(),
    body_sha256: Buffer.from(digest).toString("hex"), iat: now, exp: now + 60,
    allowedRepos: [REPO], allowed_paths: ["*"], ...claims,
  };
  const payload = Buffer.from(JSON.stringify(context)).toString("base64url");
  const signature = createHmac("sha256", KEY).update(payload).digest("base64url");
  return new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + KEY,
      "Content-Type": "application/json",
      "X-Openmanus-Context": payload,
      "X-Openmanus-Signature": signature,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
}

function fakeGitHub() {
  let main = ORIGINAL;
  const commits = [];
  const commitData = new Map([[ORIGINAL, { tree: { sha: ORIGINAL_TREE } }]]);
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || "GET";
    if (method === "GET" && path.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: main } });
    const commitMatch = path.match(/\/git\/commits\/([0-9a-f]{40})$/);
    if (method === "GET" && commitMatch) {
      const value = commitData.get(commitMatch[1]);
      return value ? Response.json(value) : new Response("Not found", { status: 404 });
    }
    if (method === "POST" && path.endsWith("/git/blobs")) return Response.json({ sha: BLOB });
    if (method === "POST" && path.endsWith("/git/trees")) return Response.json({ sha: NEW_TREE });
    if (method === "POST" && path.endsWith("/git/commits")) {
      const body = JSON.parse(init.body);
      const sha = commits.length === 0 ? FAILED_COMMIT : RECOVERY_COMMIT;
      const record = { sha, tree: body.tree, parents: body.parents, message: body.message };
      commits.push(record);
      commitData.set(sha, { tree: { sha: body.tree }, parents: body.parents });
      return Response.json({ sha });
    }
    if (method === "PATCH" && path.endsWith("/git/refs/heads/main")) {
      const body = JSON.parse(init.body);
      const next = commitData.get(body.sha);
      if (!next || next.parents?.[0] !== main) return new Response("non-fast-forward", { status: 422 });
      main = body.sha;
      return Response.json({ object: { sha: main } });
    }
    return new Response("unexpected GitHub request: " + method + " " + path, { status: 500 });
  };
  return { fetch, commits, get main() { return main; } };
}

function envFor(github, extra = {}) {
  return {
    MCP_DISPATCH_TOKEN: KEY,
    MCP_ALLOWED_REPOSITORIES: JSON.stringify([REPO]),
    MCP_DEFAULT_REPO: REPO,
    BLOB_UPLOADS: namespace(),
    ...extra,
  };
}

async function invoke(request, env) {
  return (await mcpWorker.fetch(request, env)).json();
}

test("direct main write remains high-impact and approval-gated in the chat tool catalog", () => {
  assert.equal(classifyMcpTool("direct_main_write"), "write_gated");
  assert.equal(HIGH_IMPACT_WRITE_TOOLS.has("direct_main_write"), true);
});

test("direct-main signer creates operation-bound signed context from server task and installation", async () => {
  const headers = await signAuthorizedMcpContext(
    { MCP_DISPATCH_TOKEN: KEY }, TASK, REPO,
    { ok: true, token: "installation-token", installationId: "12345" },
    "direct_main_write", { repo: REPO, expected_sha: ORIGINAL, changes: [{ path: "README.md", operation: "upsert", content: "test" }] },
  );
  const context = JSON.parse(Buffer.from(headers["X-Openmanus-Context"], "base64url").toString("utf8"));
  assert.equal(context.operation, "direct_main_write");
  assert.equal(context.user, USER);
  assert.equal(context.task_id, TASK.taskId);
  assert.equal(context.repo, REPO);
  assert.equal(context.smoke_failure_injection, undefined);
  assert.ok(headers["X-Openmanus-Signature"]);
});

test("smoke failure injection claim can only be signed in the server test scope and with the environment gate", async () => {
  const args = { repo: REPO, expected_sha: ORIGINAL, changes: [{ path: "README.md", operation: "upsert", content: "test" }] };
  await assert.rejects(() => signAuthorizedMcpContext(
    { MCP_DISPATCH_TOKEN: KEY }, TASK, REPO,
    { ok: true, token: "installation-token", installationId: "12345" },
    "direct_main_write", args, { directMainWriteSmokeTest: true },
  ), /direct_main_write_smoke_test_disabled/);
  const headers = await signAuthorizedMcpContext(
    { MCP_DISPATCH_TOKEN: KEY, DIRECT_MAIN_WRITE_SMOKE_TEST_ENABLED: "true" }, TASK, REPO,
    { ok: true, token: "installation-token", installationId: "12345" },
    "direct_main_write", args, { directMainWriteSmokeTest: true },
  );
  const context = JSON.parse(Buffer.from(headers["X-Openmanus-Context"], "base64url").toString("utf8"));
  assert.equal(context.smoke_failure_injection, true);
});

test("unsigned direct bearer cannot invoke direct_main_write", async () => {
  const env = envFor(fakeGitHub());
  const response = await invoke(new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "direct_main_write",
      arguments: { repo: REPO, expected_sha: ORIGINAL, changes: [{ path: "README.md", operation: "upsert", content: "test" }] },
    } }),
  }), env);
  assert.match(response.error.message, /signed_gateway_context_required/);
});

test("signed direct main write succeeds and advances main after integrity smoke", async () => {
  const github = fakeGitHub();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = github.fetch;
  try {
    const args = { repo: REPO, expected_sha: ORIGINAL, changes: [{ path: "README.md", operation: "upsert", content: "temporary verification marker" }] };
    const response = await invoke(await requestFor("direct_main_write", args), envFor(github));
    assert.ok(response.result, JSON.stringify(response));
    const result = JSON.parse(response.result.content[0].text);
    assert.equal(result.commitSha, FAILED_COMMIT);
    assert.equal(result.smoke.ok, true);
    assert.equal(github.main, FAILED_COMMIT);
    assert.equal(github.commits.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("signed smoke failure injection automatically commits original tree as recovery parented to failed write", async () => {
  const github = fakeGitHub();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = github.fetch;
  try {
    const args = { repo: REPO, expected_sha: ORIGINAL, changes: [{ path: "README.md", operation: "upsert", content: "temporary verification marker" }] };
    const response = await invoke(await requestFor("direct_main_write", args, { smoke_failure_injection: true }), envFor(github, {
      DIRECT_MAIN_WRITE_SMOKE_TEST_ENABLED: "true",
    }));
    assert.match(response.error.message, new RegExp("smoke_failed_recovered:" + RECOVERY_COMMIT));
    assert.equal(github.commits.length, 2);
    assert.equal(github.commits[0].sha, FAILED_COMMIT);
    assert.equal(github.commits[1].sha, RECOVERY_COMMIT);
    assert.deepEqual(github.commits[1].parents, [FAILED_COMMIT]);
    assert.equal(github.commits[1].tree, ORIGINAL_TREE);
    assert.equal(github.main, RECOVERY_COMMIT);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
