import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../worker.js";

const KEY = "mcp-test-dispatch-token";
const GITHUB_TOKEN = "github-test-token";
const REPO = "tianxin1300/openmanus-v2";
const ORIGINAL = "1".repeat(40);
const ORIGINAL_TREE = "2".repeat(40);
const BLOB = "3".repeat(40);
const NEW_TREE = "4".repeat(40);
const FAILED_COMMIT = "5".repeat(40);
const RECOVERY_COMMIT = "6".repeat(40);
const credential = "approval_" + "z".repeat(48);
const credentialHash = createHash("sha256").update(credential).digest("hex");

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
      commits.push({ sha, tree: body.tree, parents: body.parents, message: body.message });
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
    GATEWAY_GITHUB_TOKEN: GITHUB_TOKEN,
    MCP_ALLOWED_REPOSITORIES: JSON.stringify([REPO]),
    MCP_DEFAULT_REPO: REPO,
    DIRECT_MAIN_WRITE_APPROVALS: JSON.stringify({ grants: [{
      id: "worker-test-grant", repo: REPO, operation: "direct_main_write",
      expires_at: Math.floor(Date.now() / 1000) + 600, credential_sha256: credentialHash,
    }] }),
    ...extra,
  };
}

async function invoke(args, env) {
  const response = await worker.fetch(new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "direct_main_write", arguments: args } }),
  }), env);
  return response.json();
}

test("tools/list advertises the credential and optional recovery switch as the direct write contract", async () => {
  const response = await worker.fetch(new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), envFor(fakeGitHub()));
  const payload = await response.json();
  const tool = payload.result.tools.find(item => item.name === "direct_main_write");
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ["repo", "expected_sha", "approval_credential", "changes"]);
  assert.equal(tool.inputSchema.properties.smoke_failure_injection.type, "boolean");
});

test("direct bearer invokes direct_main_write with MCP-side approval credential and no signed context", async () => {
  const github = fakeGitHub();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = github.fetch;
  try {
    const response = await invoke({
      repo: REPO, expected_sha: ORIGINAL, approval_credential: credential,
      changes: [{ path: "README.md", operation: "upsert", content: "temporary direct write verification" }],
    }, envFor(github));
    assert.ok(response.result, JSON.stringify(response));
    const result = JSON.parse(response.result.content[0].text);
    assert.equal(result.commitSha, FAILED_COMMIT);
    assert.equal(result.smoke.ok, true);
    assert.equal(github.main, FAILED_COMMIT);
  } finally { globalThis.fetch = originalFetch; }
});

test("direct bearer smoke failure automatically restores the original tree", async () => {
  const github = fakeGitHub();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = github.fetch;
  try {
    const response = await invoke({
      repo: REPO, expected_sha: ORIGINAL, approval_credential: credential,
      smoke_failure_injection: true,
      changes: [{ path: "README.md", operation: "upsert", content: "temporary failure injection" }],
    }, envFor(github, { DIRECT_MAIN_WRITE_SMOKE_TEST_ENABLED: "true" }));
    assert.match(response.error.message, new RegExp("smoke_failed_recovered:" + RECOVERY_COMMIT));
    assert.equal(github.commits.length, 2);
    assert.deepEqual(github.commits[1].parents, [FAILED_COMMIT]);
    assert.equal(github.commits[1].tree, ORIGINAL_TREE);
    assert.equal(github.main, RECOVERY_COMMIT);
  } finally { globalThis.fetch = originalFetch; }
});

test("direct bearer without a matching credential is denied before GitHub writes", async () => {
  const github = fakeGitHub();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = github.fetch;
  try {
    const response = await invoke({
      repo: REPO, expected_sha: ORIGINAL, approval_credential: "wrong_" + "x".repeat(48),
      changes: [{ path: "README.md", operation: "upsert", content: "must not write" }],
    }, envFor(github));
    assert.match(response.error.message, /direct_main_write_approval_denied/);
    assert.equal(github.commits.length, 0);
    assert.equal(github.main, ORIGINAL);
  } finally { globalThis.fetch = originalFetch; }
});
