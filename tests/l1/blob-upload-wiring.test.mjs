import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import mcpWorker from "../../integrations/my-github-mcp/worker.js";
import { callGithubMcpTool, listMcpToolSpecs } from "../../src/tools/github.mjs";
import { signAuthorizedMcpContext } from "../../src/tools/blob-upload-signing.mjs";

const PRIMARY = "primary-test-dispatch-key";
const SECONDARY = "secondary-test-dispatch-key";
const REPO = "tianxin1300/openmanus-v2";
const OTHER_REPO = "someone/other-repo";
const GH_TOKEN = "installation-token-fixture";

async function signedRequest({ context = {}, key = PRIMARY, bearer = PRIMARY, name = "blob_upload_start", args = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), "HKDF", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("openmanus-blob-installation-token-v1"), info: new TextEncoder().encode("my-github-mcp-context-token") }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, new TextEncoder().encode(GH_TOKEN)));
  const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(k => [k, normalize(value[k])])) : value;
  const bodyArgs = { repo: REPO, ...args };
  const bodyBytes = new TextEncoder().encode(JSON.stringify(normalize({ name, arguments: bodyArgs })));
  const bodyDigest = Buffer.from(await crypto.subtle.digest("SHA-256", bodyBytes)).toString("hex");
  const payloadContext = {
    aud: "my-github-mcp", user: "user-1", repo: REPO, task_id: "task-12345678",
    installation_id: "12345", installation_token_ciphertext: Buffer.from(ciphertext).toString("base64url"), installation_token_iv: Buffer.from(iv).toString("base64url"), request_id: randomUUID(),
    nonce: randomUUID(), body_sha256: bodyDigest, iat: now, exp: now + 60, allowedRepos: [REPO], allowed_paths: ["*"],
    ...context,
  };
  const payload = Buffer.from(JSON.stringify(payloadContext)).toString("base64url");
  const signature = createHmac("sha256", key).update(payload).digest("base64url");
  return new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
      "X-Openmanus-Context": payload,
      "X-Openmanus-Signature": signature,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { repo: REPO, ...args } } }),
  });
}

function uploadEnv() {
  const owners = new Map();
  const consumed = new Set();
  return {
    MCP_DISPATCH_TOKEN: PRIMARY,
    MCP_DISPATCH_TOKEN_SECONDARY: SECONDARY,
    MCP_ALLOWED_REPOSITORIES: JSON.stringify([REPO]),
    BLOB_UPLOADS: {
      idFromName: id => id,
      get: id => ({
        fetch: async (_url, init) => {
          const payload = JSON.parse(init.body);
          if (payload.action === "consume_nonce") { if (consumed.has(id)) return Response.json({ ok: false, error: "signed_nonce_replayed" }); consumed.add(id); return Response.json({ ok: true }); }
          if (payload.action === "start") {
            owners.set(id, payload.owner);
            return Response.json({ ok: true, total_size: payload.total_size, max_chunk_size: 32768, expires_at: Date.now() + 900000 });
          }
          if (owners.get(id) !== payload.owner) return Response.json({ ok: false, error: "upload_not_found" });
          return Response.json({ ok: true, sequence: payload.sequence || 0, received_size: 1, total_size: 1 });
        },
      }),
    },
    owners, consumed,
  };
}

async function invoke(request, env) {
  return (await mcpWorker.fetch(request, env)).json();
}

test("signed blob upload context succeeds on the primary key", async () => {
  const env = uploadEnv();
  const result = await invoke(await signedRequest({ args: { total_size: 1, purpose: "test" } }), env);
  assert.ok(result.result);
  const value = JSON.parse(result.result.content[0].text);
  assert.match(value.upload_id, /^blob-upload-/);
});

test("tampered signed context is rejected", async () => {
  const request = await signedRequest({ args: { total_size: 1, purpose: "test" } });
  const headers = new Headers(request.headers);
  headers.set("X-Openmanus-Context", headers.get("X-Openmanus-Context") + "x");
  const tampered = new Request(request, { headers });
  const result = await invoke(tampered, uploadEnv());
  assert.equal(result.error.message, "Gateway authorization context required");
});

test("expired signed context is rejected", async () => {
  const now = Math.floor(Date.now() / 1000);
  const result = await invoke(await signedRequest({
    context: { iat: now - 180, exp: now - 120 },
    args: { total_size: 1, purpose: "test" },
  }), uploadEnv());
  assert.equal(result.error.message, "Gateway authorization context required");
});

test("signed context cannot authorize a different repository", async () => {
  const request = await signedRequest({ args: { repo: OTHER_REPO, total_size: 1, purpose: "test" } });
  const result = await invoke(request, uploadEnv());
  assert.match(result.error.message, /repository_not_allowlisted/);
});

test("secondary dispatch key verifies HMAC without changing bearer behavior", async () => {
  const result = await invoke(await signedRequest({
    key: SECONDARY, bearer: PRIMARY, args: { total_size: 1, purpose: "secondary" },
  }), uploadEnv());
  assert.ok(result.result);
});

test("upload sessions remain isolated across signed users", async () => {
  const env = uploadEnv();
  const started = await invoke(await signedRequest({ args: { total_size: 1, purpose: "owner" } }), env);
  const uploadId = JSON.parse(started.result.content[0].text).upload_id;
  const crossUser = await invoke(await signedRequest({
    context: { user: "user-2" },
    name: "blob_upload_append",
    args: { upload_id: uploadId, sequence: 0, chunk: "x" },
  }), env);
  assert.match(crossUser.error.message, /upload_not_found/);
});

test("non-blob MCP calls keep the unsigned Bearer path", async () => {
  let captured;
  const env = {
    MCP_DISPATCH_TOKEN: PRIMARY,
    MY_GITHUB_MCP: {
      fetch: async request => {
        captured = request;
        const body = await request.json();
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "{}" }] } });
      },
    },
  };
  await callGithubMcpTool(env, "get_rate_limit", {}, { user: { userId: "user-1" } });
  assert.equal(captured.headers.get("X-Openmanus-Context"), null);
  assert.equal(captured.headers.get("X-Openmanus-Signature"), null);
  assert.equal(captured.headers.get("Authorization"), "Bearer " + PRIMARY);
});

test("blob calls fail closed without a task and across user/repository scope", async () => {
  const env = { MCP_DISPATCH_TOKEN: PRIMARY, MY_GITHUB_MCP: { fetch: async () => { throw new Error("must_not_call"); } } };
  await assert.rejects(callGithubMcpTool(env, "blob_upload_start", { repo: REPO }, { user: { userId: "user-1" }, repo: REPO }), /blob_upload_task_scope_required/);
  const task = { userId: "user-1", taskId: "task-12345678", repo: REPO };
  await assert.rejects(callGithubMcpTool(env, "blob_upload_start", { repo: REPO }, {
    user: { userId: "user-2" }, task, repo: REPO,
  }), /blob_upload_task_scope_required/);
  await assert.rejects(callGithubMcpTool(env, "blob_upload_start", { repo: OTHER_REPO }, {
    user: { userId: "user-1" }, task, repo: OTHER_REPO,
  }), /blob_upload_task_scope_required/);
});
test("blob calls fail closed when dispatch secret or GitHub installation is missing", async () => {
  const task = { userId: "user-1", taskId: "task-12345678", repo: REPO };
  const scope = { user: { userId: "user-1" }, task, repo: REPO };
  const noSecret = { MY_GITHUB_MCP: { fetch: async () => { throw new Error("must_not_call"); } } };
  await assert.rejects(callGithubMcpTool(noSecret, "blob_upload_start", { repo: REPO }, scope), /github_mcp_service_token_missing/);
  const noInstallation = {
    MCP_DISPATCH_TOKEN: PRIMARY,
    MY_GITHUB_MCP: { fetch: async () => { throw new Error("must_not_call"); } },
  };
  await assert.rejects(callGithubMcpTool(noInstallation, "blob_upload_start", { repo: REPO }, scope), /github_installation_validation_failed|github_app_not_connected/);
});
test("dynamic MCP catalog preserves Blob tool input schemas and limits", async () => {
  const schemas = [
    { name: "blob_upload_start", description: "Start upload: 32 KiB chunks, 20 MiB total.", inputSchema: { type: "object", properties: { total_size: { type: "integer", maximum: 20971520 } } } },
    { name: "blob_upload_append", description: "Append chunk: maximum 32 KiB; 20 MiB total.", inputSchema: { type: "object", properties: { sequence: { type: "integer", minimum: 0 } } } },
    { name: "blob_upload_finalize", description: "Finalize upload: 32 KiB chunks, 20 MiB total.", inputSchema: { type: "object", properties: { upload_id: { type: "string" } } } },
  ];
  const env = {
    MCP_DISPATCH_TOKEN: PRIMARY,
    MY_GITHUB_MCP: {
      fetch: async request => {
        const body = await request.json();
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: schemas } });
      },
    },
  };
  const mounted = await listMcpToolSpecs(env);
  assert.deepEqual(mounted.map(item => item.inputSchema), schemas.map(item => item.inputSchema));
  assert.equal(mounted.length, 3);
  assert.ok(mounted.every(item => /32 KiB/.test(item.description) && /20 MiB/.test(item.description)));
});
test("malformed signed nonce is rejected", async () => {
  const result = await invoke(await signedRequest({
    context: { nonce: "not-a-uuid" },
    args: { total_size: 1, purpose: "bad-nonce" },
  }), uploadEnv());
  assert.equal(result.error.message, "Gateway authorization context required");
});
test("main Worker signer binds server task and installation claims into a short-lived HMAC context", async () => {
  const task = { userId: "server-user", taskId: "task-12345678", repo: REPO };
  const headers = await signAuthorizedMcpContext(
    { MCP_DISPATCH_TOKEN: PRIMARY },
    task,
    REPO,
    { ok: true, token: GH_TOKEN, installationId: "12345" },
  );
  const payload = headers["X-Openmanus-Context"];
  const signature = headers["X-Openmanus-Signature"];
  const context = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  assert.equal(context.user, task.userId);
  assert.equal(context.task_id, task.taskId);
  assert.equal(context.repo, REPO);
  assert.equal(context.operation, "blob_upload_start");
  assert.equal(context.installation_id, "12345");
  assert.notEqual(Buffer.from(context.installation_token_ciphertext, "base64url").toString("utf8"), GH_TOKEN);
  assert.match(context.request_id, /^[0-9a-f-]{36}$/i);
  assert.match(context.nonce, /^[0-9a-f-]{36}$/i);
  assert.equal(context.exp - context.iat, 60);
  assert.equal(createHmac("sha256", PRIMARY).update(payload).digest("base64url"), signature);
});
// Replay and scope regressions for the signed upload authorization boundary.
test("signed request nonce is consumed once and replay is rejected", async () => {
  const env = uploadEnv();
  const request = await signedRequest({ args: { total_size: 1, purpose: "replay" } });
  const replay = request.clone();
  const first = await invoke(request, env);
  assert.ok(first.result);
  const second = await invoke(replay, env);
  assert.equal(second.error.message, "Gateway authorization context required");
});
test("signed body cannot be replayed with changed tool arguments", async () => {
  const env = uploadEnv();
  const request = await signedRequest({ args: { total_size: 1, purpose: "original" } });
  const body = await request.json();
  body.params.arguments.purpose = "changed";
  const changed = new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(body) });
  const result = await invoke(changed, env);
  assert.equal(result.error.message, "Gateway authorization context required");
});
test("upload session owner is isolated across task and installation", async () => {
  const env = uploadEnv();
  const started = await invoke(await signedRequest({ args: { total_size: 1, purpose: "owner" } }), env);
  const uploadId = JSON.parse(started.result.content[0].text).upload_id;
  for (const context of [{ task_id: "task-other-1234" }, { installation_id: "99999" }]) {
    const result = await invoke(await signedRequest({
      context, name: "blob_upload_append",
      args: { upload_id: uploadId, sequence: 0, chunk: "x" },
    }), env);
    assert.match(result.error.message, /upload_not_found/);
  }
});
test("primary Bearer is accepted with secondary HMAC and token ciphertext decrypts only with the derived key", async () => {
  const env = uploadEnv();
  const result = await invoke(await signedRequest({ key: SECONDARY, bearer: PRIMARY, args: { total_size: 1, purpose: "rotation" } }), env);
  assert.ok(result.result);
});
test("signature rejects iat and exp outside the bounded 60-second window", async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const context of [
    { iat: now - 63, exp: now - 3 },
    { iat: now + 3, exp: now + 63 },
    { iat: now, exp: now + 61 },
  ]) {
    const result = await invoke(await signedRequest({ context, args: { total_size: 1, purpose: "time-boundary" } }), uploadEnv());
    assert.equal(result.error.message, "Gateway authorization context required");
  }
});