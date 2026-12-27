import test from "node:test";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import sodium from "libsodium-wrappers-sumo";
import mcpWorker, { repositoryFileSource, workspaceRunnerSourceContractValid } from "../worker.js";
import { sealSecret } from "../sealed-box.js";

const DISPATCH = "test-mcp-dispatch-token";
const GH_TOKEN = "ghp_test_fixture_secret_token_1234567890";
const REPO = "tianxin1300/openmanus-v2";
const SHA = "a".repeat(40);
const TREE = "b".repeat(40);
const BLOB = "c".repeat(40);
const COMMIT = "d".repeat(40);

function rpc(name, args = {}) {
  return new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + DISPATCH },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { repo: REPO, ...args } } })
  });
}
function env() {
  return { MCP_DISPATCH_TOKEN: DISPATCH, GATEWAY_GITHUB_TOKEN: GH_TOKEN, MCP_ALLOWED_REPOSITORIES: JSON.stringify([REPO]) };
}
async function call(name, args = {}) {
  const response = await mcpWorker.fetch(rpc(name, args), env());
  return response.json();
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}
function raw(data, status = 200) {
  return new Response(data, { status, headers: { "Content-Type": "text/plain" } });
}
async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try { await fn(); } finally { globalThis.fetch = original; }
}
test("trusted workflow blob anchor rejects executable tampering that preserves marker strings", async () => {
  const path = ".github/workflows/workspace-runner.yml";
  const source = readFileSync(new URL("../../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  const tampered = source.replace('cd "$WORKSPACE_DIR"', 'cd "$RUNNER_TEMP"');
  assert.notEqual(tampered, source);
  assert.match(tampered, /request_id/);
  const executor = readFileSync(new URL("../../../scripts/runner-execute-sandbox.mjs", import.meta.url), "utf8");
  assert.match(executor, /git apply --check/);
  assert.match(tampered, /request_id/);
  const gitBlobSha = (content) => createHash("sha1").update("blob " + Buffer.byteLength(content) + "\0").update(content).digest("hex");
  const apiResponse = (content) => json({ encoding: "base64", content: Buffer.from(content).toString("base64"), sha: gitBlobSha(content) });
  await withFetch(async (url) => {
    assert.match(String(url), /contents\/\.github\/workflows\/workspace-runner\.yml\?ref=main$/);
    return apiResponse(source);
  }, async () => {
    assert.equal(await repositoryFileSource(GH_TOKEN, REPO, path), source.replace(/\r\n/g, "\n").replace(/\\n/g, "\n"));
  });
  await withFetch(async (url) => {
    assert.match(String(url), /contents\/\.github\/workflows\/workspace-runner\.yml\?ref=main$/);
    return apiResponse(tampered);
  }, async () => {
    await assert.rejects(repositoryFileSource(GH_TOKEN, REPO, path), /trusted_workflow_anchor_mismatch/);
  });
  const tamperedSha = gitBlobSha(tampered);
  await withFetch(async (url) => {
    const value = String(url);
    if (value.includes("/contents/.github/workflows/workspace-runner.yml?ref=main")) return json({ message: "contents endpoint unavailable" }, 503);
    if (value.endsWith("/git/ref/heads/main")) return json({ object: { sha: "d".repeat(40) } });
    if (value.endsWith("/git/commits/" + "d".repeat(40))) return json({ tree: { sha: "e".repeat(40) } });
    if (value.endsWith("/git/trees/" + "e".repeat(40) + "?recursive=1")) return json({ tree: [{ path, type: "blob", sha: tamperedSha }] });
    if (value.endsWith("/git/blobs/" + tamperedSha)) return json({ encoding: "base64", content: Buffer.from(tampered).toString("base64") });
    throw new Error("unexpected Git blob fallback URL " + value);
  }, async () => {
    await assert.rejects(repositoryFileSource(GH_TOKEN, REPO, path), /trusted_workflow_anchor_mismatch/);
  });
});

test("trusted relay workflow anchor rejects executable tampering through Contents and Git Blob fallback", async () => {
  const path = ".github/workflows/controlled-workflow-dispatch-relay.yml";
  const source = readFileSync(new URL("../../../.github/workflows/controlled-workflow-dispatch-relay.yml", import.meta.url), "utf8");
  const tampered = source.replace(
    'if actor != repo.split("/", 1)[0]:',
    'if False and actor != repo.split("/", 1)[0]:'
  );
  assert.notEqual(tampered, source);
  assert.ok(tampered.includes("if False and actor != repo.split(\"/\", 1)[0]:"));
  assert.match(tampered, /relay_actor_not_authorized/);
  const gitBlobSha = (content) => createHash("sha1").update("blob " + Buffer.byteLength(content) + "\0").update(content).digest("hex");
  const apiResponse = (content) => json({ encoding: "base64", content: Buffer.from(content).toString("base64"), sha: gitBlobSha(content) });
  await withFetch(async (url) => {
    assert.match(String(url), /contents\/\.github\/workflows\/controlled-workflow-dispatch-relay\.yml\?ref=main$/);
    return apiResponse(source);
  }, async () => {
    assert.equal(await repositoryFileSource(GH_TOKEN, REPO, path), source.replace(/\r\n/g, "\n").replace(/\\n/g, "\n"));
  });
  await withFetch(async (url) => {
    assert.match(String(url), /contents\/\.github\/workflows\/controlled-workflow-dispatch-relay\.yml\?ref=main$/);
    return apiResponse(tampered);
  }, async () => {
    await assert.rejects(repositoryFileSource(GH_TOKEN, REPO, path), /trusted_workflow_anchor_mismatch/);
  });
  const tamperedSha = gitBlobSha(tampered);
  await withFetch(async (url) => {
    const value = String(url);
    if (value.includes("/contents/.github/workflows/controlled-workflow-dispatch-relay.yml?ref=main")) return json({ message: "contents endpoint unavailable" }, 503);
    if (value.endsWith("/git/ref/heads/main")) return json({ object: { sha: "d".repeat(40) } });
    if (value.endsWith("/git/commits/" + "d".repeat(40))) return json({ tree: { sha: "e".repeat(40) } });
    if (value.endsWith("/git/trees/" + "e".repeat(40) + "?recursive=1")) return json({ tree: [{ path, type: "blob", sha: tamperedSha }] });
    if (value.endsWith("/git/blobs/" + tamperedSha)) return json({ encoding: "base64", content: Buffer.from(tampered).toString("base64") });
    throw new Error("unexpected relay Git blob fallback URL " + value);
  }, async () => {
    await assert.rejects(repositoryFileSource(GH_TOKEN, REPO, path), /trusted_workflow_anchor_mismatch/);
  });
});

function storedZipEntries(entries) {
  const localParts = [], centralParts = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const filename = Buffer.from(name), data = Buffer.from(content), local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42);
    localParts.push(local, filename, data);
    centralParts.push(central, filename);
    offset += local.length + filename.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function deflatedZipEntries(entries) {
  const localParts = [], centralParts = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const filename = Buffer.from(name), raw = Buffer.from(content), data = deflateRawSync(raw), local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42);
    localParts.push(local, filename, data);
    centralParts.push(central, filename);
    offset += local.length + filename.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function storedZipEntry(name, content) {
  const filename = Buffer.from(name), data = Buffer.from(content), local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(filename.length, 28);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + filename.length, 12); end.writeUInt32LE(30 + filename.length + data.length, 16);
  return Buffer.concat([local, filename, data, central, filename, end]);
}

test("MCP_VERIFY_TOKEN authenticates tools/list only, without enabling tool calls", async () => {
  const verificationToken = "ephemeral-verification-token-fixture-1234567890";
  const verificationEnv = { MCP_VERIFY_TOKEN: verificationToken };
  const listRequest = new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + verificationToken, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
  });
  const listResponse = await mcpWorker.fetch(listRequest, verificationEnv);
  assert.equal(listResponse.status, 200);
  const listedTools = (await listResponse.json()).result.tools;
  assert.equal(listedTools.length, 79);
  for (const name of ["blob_upload_start", "blob_upload_append", "blob_upload_finalize"]) {
    assert.ok(listedTools.some(tool => tool.name === name), `tools/list must expose ${name}`);
  }

  const callRequest = new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + verificationToken, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_repo", arguments: { repo: REPO } } })
  });
  const callResponse = await mcpWorker.fetch(callRequest, verificationEnv);
  assert.equal(callResponse.status, 403);
});

test("primary and secondary dispatch tokens retain tools/call authentication", async () => {
  for (const credentials of [
    { MCP_DISPATCH_TOKEN: DISPATCH },
    { MCP_DISPATCH_TOKEN: "unused-primary", MCP_DISPATCH_TOKEN_SECONDARY: "secondary-fixture-token" }
  ]) {
    const token = credentials.MCP_DISPATCH_TOKEN === DISPATCH ? DISPATCH : credentials.MCP_DISPATCH_TOKEN_SECONDARY;
    const request = new Request("https://mcp.internal/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "unknown-tool", arguments: {} } })
    });
    const response = await mcpWorker.fetch(request, { ...env(), ...credentials });
    assert.equal(response.status, 200);
    assert.ok((await response.json()).error, "unknown tool should reach normal tool dispatch, not verification-token rejection");
  }
});

test("sealed-box implementation matches the RFC 7748 X25519 public-key vector and libsodium sealed-box format", async () => {
  await sodium.ready;
  const seed = sodium.from_hex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
  assert.equal(
    sodium.to_hex(sodium.crypto_scalarmult_base(seed)),
    "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"
  );
  const keypair = sodium.crypto_box_keypair();
  const message = "GitHub Actions sealed-box interoperability test";
  const encrypted = await sealSecret(message, sodium.to_base64(keypair.publicKey, sodium.base64_variants.ORIGINAL));
  const bytes = sodium.from_base64(encrypted, sodium.base64_variants.ORIGINAL);
  assert.equal(bytes.length, sodium.from_string(message).length + sodium.crypto_box_SEALBYTES);
  assert.equal(sodium.to_string(sodium.crypto_box_seal_open(bytes, keypair.publicKey, keypair.privateKey)), message);
});

test("sealed-box helper fails closed for invalid keys and never returns plaintext", async () => {
  await assert.rejects(() => sealSecret("never-log-this", "not-base64"), /github_public_key_invalid/);
  await assert.rejects(() => sealSecret("never-log-this", sodium.to_base64(new Uint8Array(12))), /github_secret_encryption_failed/);
});

test("search_code_context returns exact matching line numbers and bounded context", async () => {
  await withFetch(async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/search/code") return json({ items: [{ path: "src/example.js", html_url: "https://github.com/x/y/blob/main/src/example.js", sha: BLOB }] });
    if (url.pathname === "/repos/" + REPO) return json({ default_branch: "main" });
    if (url.pathname.endsWith("/contents/src/example.js")) return raw("before\nneedle first\nafter\nneedle second\nlast\n");
    return json({ message: "unexpected " + url.pathname }, 404);
  }, async () => {
    const result = await call("search_code_context", { query: "needle", context_lines: 1 });
    const data = JSON.parse(result.result.content[0].text);
    assert.equal(data.items[0].hits.length, 2);
    assert.equal(data.items[0].hits[0].line, 2);
    assert.deepEqual(data.items[0].hits[0].context.map(x => x.line), [1, 2, 3]);
  });
});

test("list_file_commits calls the path-scoped commits endpoint", async () => {
  await withFetch(async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    assert.equal(url.pathname, "/repos/" + REPO + "/commits");
    assert.equal(url.searchParams.get("path"), "src/a.js");
    assert.equal(url.searchParams.get("sha"), "feature/test");
    return json([{ sha: SHA }]);
  }, async () => {
    const result = await call("list_file_commits", { path: "src/a.js", branch: "feature/test" });
    assert.equal(JSON.parse(result.result.content[0].text)[0].sha, SHA);
  });
});

test("get_pr_diff returns unified diff text and truncation metadata", async () => {
  await withFetch(async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    assert.equal(url.pathname, "/repos/" + REPO + "/pulls/7");
    assert.equal(init.headers.Accept, "application/vnd.github.diff");
    return raw("diff --git a/a b/a\n+ok\n");
  }, async () => {
    const result = await call("get_pr_diff", { pr_number: 7 });
    const data = JSON.parse(result.result.content[0].text);
    assert.match(data.diff, /diff --git/);
    assert.equal(data.truncated, false);
  });
});

test("get_check_status aggregates checks and legacy commit statuses", async () => {
  await withFetch(async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname.endsWith("/check-runs")) return json({ check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] });
    if (url.pathname.endsWith("/status")) return json({ statuses: [{ context: "deploy", state: "pending" }] });
    return json({}, 404);
  }, async () => {
    const result = await call("get_check_status", { ref: SHA });
    assert.equal(JSON.parse(result.result.content[0].text).overall, "pending");
  });
});

test("batch_patch commits multiple files with one branch-ref update", async () => {
  const calls = [];
  await withFetch(async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url), method = init.method || "GET";
    calls.push({ path: url.pathname, method });
    if (url.pathname === "/repos/" + REPO + "/branches/feature%2Ftest") return json({ commit: { sha: SHA }, protected: false });
    if (url.pathname === "/repos/" + REPO) return json({ default_branch: "main" });
    if (url.pathname.endsWith("/protection")) return json({ message: "Not Found" }, 404);
    if (url.pathname === "/repos/" + REPO + "/git/commits/" + SHA) return json({ tree: { sha: TREE } });
    if (url.pathname === "/repos/" + REPO + "/git/trees/" + TREE && url.searchParams.get("recursive") === "1") return json({ tree: [
      { path: "a.txt", type: "blob", mode: "100644", sha: BLOB },
      { path: "b.txt", type: "blob", mode: "100644", sha: "e".repeat(40) }
    ] });
    if (url.pathname === "/repos/" + REPO + "/git/blobs/" + BLOB) return json({ encoding: "base64", content: btoa("old-a") });
    if (url.pathname === "/repos/" + REPO + "/git/blobs/" + "e".repeat(40)) return json({ encoding: "base64", content: btoa("old-b") });
    if (url.pathname === "/repos/" + REPO + "/git/blobs" && method === "POST") return json({ sha: "f".repeat(40) }, 201);
    if (url.pathname === "/repos/" + REPO + "/git/trees" && method === "POST") return json({ sha: "1".repeat(40) }, 201);
    if (url.pathname === "/repos/" + REPO + "/git/commits" && method === "POST") return json({ sha: COMMIT }, 201);
    if (url.pathname === "/repos/" + REPO + "/git/refs/heads/feature/test" && method === "PATCH") return json({ ref: "refs/heads/feature/test" });
    return json({ message: "unexpected " + method + " " + url.pathname }, 404);
  }, async () => {
    const result = await call("batch_patch", { branch: "feature/test", patches: [
      { path: "a.txt", search: "old-a", replace: "new-a" },
      { path: "b.txt", search: "old-b", replace: "new-b" }
    ] });
    assert.equal(result.error, undefined);
    const data = JSON.parse(result.result.content[0].text);
    assert.equal(data.atomic, true);
    assert.deepEqual(data.changed_paths, ["a.txt", "b.txt"]);
    assert.equal(calls.filter(x => x.method === "PATCH" && x.path.includes("/git/refs/")).length, 1);
  });
});

test("move_file creates one tree commit and moves the blob without rewriting content", async () => {
  let movedTree;
  await withFetch(async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url), method = init.method || "GET";
    if (url.pathname === "/repos/" + REPO + "/branches/feature%2Ftest") return json({ commit: { sha: SHA }, protected: false });
    if (url.pathname === "/repos/" + REPO) return json({ default_branch: "main" });
    if (url.pathname.endsWith("/protection")) return json({}, 404);
    if (url.pathname === "/repos/" + REPO + "/git/commits/" + SHA) return json({ tree: { sha: TREE } });
    if (url.pathname === "/repos/" + REPO + "/git/trees/" + TREE && url.searchParams.get("recursive") === "1") return json({ tree: [{ path: "old.txt", type: "blob", mode: "100644", sha: BLOB }] });
    if (url.pathname === "/repos/" + REPO + "/git/trees" && method === "POST") { movedTree = JSON.parse(init.body).tree; return json({ sha: "1".repeat(40) }, 201); }
    if (url.pathname === "/repos/" + REPO + "/git/commits" && method === "POST") return json({ sha: COMMIT }, 201);
    if (url.pathname === "/repos/" + REPO + "/git/refs/heads/feature/test" && method === "PATCH") return json({});
    return json({ message: "unexpected " + method + " " + url.pathname }, 404);
  }, async () => {
    const result = await call("move_file", { branch: "feature/test", from_path: "old.txt", to_path: "new.txt" });
    assert.equal(result.error, undefined);
    assert.deepEqual(movedTree, [
      { path: "old.txt", mode: "100644", type: "blob", sha: null },
      { path: "new.txt", mode: "100644", type: "blob", sha: BLOB }
    ]);
  });
});

test("create_tag and create_release use the tag and release APIs", async () => {
  const calls = [];
  let tagCreated = false;
  await withFetch(async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url), method = init.method || "GET";
    calls.push({ path: url.pathname, method });
    if (url.pathname === "/repos/" + REPO + "/commits/" + SHA) return json({ sha: SHA });
    if (url.pathname === "/repos/" + REPO + "/git/ref/tags/v1.0.0") return tagCreated ? json({ ref: "refs/tags/v1.0.0", object: { sha: "2".repeat(40) } }) : json({ message: "Not Found" }, 404);
    if (url.pathname === "/repos/" + REPO + "/git/tags" && method === "POST") return json({ sha: "2".repeat(40) }, 201);
    if (url.pathname === "/repos/" + REPO + "/git/refs" && method === "POST") { tagCreated = true; return json({ ref: "refs/tags/v1.0.0" }, 201); }
    if (url.pathname === "/repos/" + REPO + "/releases" && method === "POST") return json({ id: 9, tag_name: "v1.0.0", html_url: "https://github.com/x/y/releases/tag/v1.0.0" }, 201);
    return json({ message: "unexpected " + method + " " + url.pathname }, 404);
  }, async () => {
    const tag = await call("create_tag", { tag: "v1.0.0", target_sha: SHA });
    assert.equal(tag.error, undefined);
    const release = await call("create_release", { tag_name: "v1.0.0", name: "v1.0.0" });
    assert.equal(release.error, undefined);
    assert.ok(calls.some(x => x.path.endsWith("/git/tags") && x.method === "POST"));
    assert.ok(calls.some(x => x.path.endsWith("/releases") && x.method === "POST"));
  });
});

test("update_issue supports labels and assignees", async () => {
  let body;
  await withFetch(async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    assert.equal(url.pathname, "/repos/" + REPO + "/issues/12");
    assert.equal(init.method, "PATCH");
    body = JSON.parse(init.body);
    return json({ number: 12, labels: body.labels, assignees: body.assignees });
  }, async () => {
    const result = await call("update_issue", { issue_number: 12, labels: ["bug"], assignees: ["octocat"] });
    assert.equal(result.error, undefined);
    assert.deepEqual(body.labels, ["bug"]);
    assert.deepEqual(body.assignees, ["octocat"]);
  });
});

test("list_secret_names and list_variable_names return metadata only", async () => {
  await withFetch(async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname.endsWith("/actions/secrets")) return json({ total_count: 1, secrets: [{ name: "CI_TOKEN", updated_at: "2026-01-01" }] });
    if (url.pathname.endsWith("/actions/variables")) return json({ total_count: 1, variables: [{ name: "REGION", updated_at: "2026-01-02" }] });
    return json({}, 404);
  }, async () => {
    const secrets = JSON.parse((await call("list_secret_names")).result.content[0].text);
    const variables = JSON.parse((await call("list_variable_names")).result.content[0].text);
    assert.deepEqual(secrets.secrets.map(x => x.name), ["CI_TOKEN"]);
    assert.equal(secrets.values_returned, false);
    assert.deepEqual(variables.variables.map(x => x.name), ["REGION"]);
    assert.equal(variables.values_returned, false);
  });
});

test("set_secret encrypts using the GitHub public key and never returns plaintext (mock only)", async () => {
  await sodium.ready;
  const keypair = sodium.crypto_box_keypair();
  let putBody;
  await withFetch(async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url), method = init.method || "GET";
    if (url.pathname.endsWith("/actions/secrets/public-key")) return json({ key: sodium.to_base64(keypair.publicKey, sodium.base64_variants.ORIGINAL), key_id: "mock-key-id" });
    if (url.pathname.endsWith("/actions/secrets/TEST_SECRET") && method === "PUT") { putBody = JSON.parse(init.body); return new Response(null, { status: 201 }); }
    return json({ message: "unexpected " + method + " " + url.pathname }, 404);
  }, async () => {
    const plaintext = "mock-only-secret-value";
    const result = await call("set_secret", { secret_name: "TEST_SECRET", secret_value: plaintext });
    assert.equal(result.error, undefined);
    const data = JSON.parse(result.result.content[0].text);
    assert.equal(data.encrypted, true);
    assert.equal(data.plaintext_returned, false);
    assert.ok(putBody.encrypted_value);
    assert.notEqual(putBody.encrypted_value, plaintext);
    const opened = sodium.crypto_box_seal_open(
      sodium.from_base64(putBody.encrypted_value, sodium.base64_variants.ORIGINAL),
      keypair.publicKey,
      keypair.privateKey
    );
    assert.equal(sodium.to_string(opened), plaintext);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(plaintext));
  });
});

test("set_variable creates or updates without echoing the variable value", async () => {
  let stored;
  await withFetch(async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url), method = init.method || "GET";
    if (url.pathname.endsWith("/actions/variables/REGION") && method === "GET") return json({ message: "Not Found" }, 404);
    if (url.pathname.endsWith("/actions/variables") && method === "POST") { stored = JSON.parse(init.body); return json({ name: stored.name }, 201); }
    return json({}, 404);
  }, async () => {
    const result = await call("set_variable", { variable_name: "REGION", value: "eu-west-1" });
    assert.equal(result.error, undefined);
    assert.equal(stored.value, "eu-west-1");
    assert.doesNotMatch(JSON.stringify(result), /eu-west-1/);
  });
});

test("download_artifact validates the Runner manifest and reads complete logs by page", async () => {
  const log = "alpha\nbeta\ngamma";
  const manifest = JSON.stringify({ version: 1, files: [{ name: "command-0-stdout.log", size_bytes: Buffer.byteLength(log), total_lines: 3, sha256: createHash("sha256").update(log).digest("hex") }] });
  const zip = storedZipEntries([["command-0-stdout.log", log], ["workspace-exec-manifest.json", manifest]]);
  await withFetch(async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/repos/" + REPO + "/actions/artifacts/99") {
      return json({ id: 99, name: "workspace-exec-test.zip", size_in_bytes: zip.length, expired: false, archive_download_url: "https://api.github.com/artifacts/99.zip" });
    }
    if (url.pathname === "/repos/" + REPO + "/actions/artifacts/99/zip") {
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: "https://artifact-download.example/99.zip" } });
    }
    if (url.href === "https://artifact-download.example/99.zip") return new Response(zip);
    throw new Error("unexpected_artifact_fetch:" + url.href);
  }, async () => {
    const metadata = JSON.parse((await call("download_artifact", { artifact_id: 99 })).result.content[0].text);
    assert.equal(metadata.artifact.id, 99);
    assert.equal(metadata.download_url_requires_github_authorization, true);
    const first = JSON.parse((await call("download_artifact", { artifact_id: 99, page: 1, page_size: 2 })).result.content[0].text);
    assert.equal(first.content, "alpha\nbeta");
    assert.equal(first.total_lines, 3);
    assert.equal(first.total_pages, 2);
    assert.equal(first.has_next, true);
    assert.equal(first.total_bytes, Buffer.byteLength(log));
    assert.equal(first.manifest_total_bytes, Buffer.byteLength(log));
    assert.equal(first.file_manifest[0].name, "command-0-stdout.log");
    const second = JSON.parse((await call("download_artifact", { artifact_id: 99, page: 2, page_size: 2 })).result.content[0].text);
    assert.equal(second.content, "gamma");
    assert.equal(second.has_next, false);
  });
});

test("download_artifact sorts command numbers, verifies manifests, and rejects unsafe ZIP paths", async () => {
  const two = "command-2-stdout.log", ten = "command-10-stdout.log";
  const twoText = "two", tenText = "ten";
  const manifestFor = (hash = false) => JSON.stringify({ version: 1, files: [
    { name: two, size_bytes: Buffer.byteLength(twoText), total_lines: 1, sha256: hash ? "0".repeat(64) : createHash("sha256").update(twoText).digest("hex") },
    { name: ten, size_bytes: Buffer.byteLength(tenText), total_lines: 1, sha256: createHash("sha256").update(tenText).digest("hex") },
  ] });
  const numericZip = storedZipEntries([[ten, tenText], [two, twoText], ["workspace-exec-manifest.json", manifestFor()]]);
  await withFetch(async (url) => {
    if (String(url).endsWith("/actions/artifacts/101")) return json({ id: 101, name: "workspace-exec-numeric", size_in_bytes: numericZip.length, expired: false });
    if (String(url).endsWith("/actions/artifacts/101/zip")) return new Response(numericZip);
    throw new Error("unexpected numeric artifact URL " + url);
  }, async () => {
    const response = await call("download_artifact", { artifact_id: 101, page: 1, page_size: 10 });
    const data = JSON.parse(response.result.content[0].text);
    assert.equal(data.content, "two\nten");
    assert.deepEqual(data.file_manifest.map((item) => item.name), [two, ten]);
  });

  const corruptZip = storedZipEntries([[two, twoText], [ten, tenText], ["workspace-exec-manifest.json", manifestFor(true)]]);
  await withFetch(async (url) => {
    if (String(url).endsWith("/actions/artifacts/102")) return json({ id: 102, name: "workspace-exec-corrupt", size_in_bytes: corruptZip.length, expired: false });
    if (String(url).endsWith("/actions/artifacts/102/zip")) return new Response(corruptZip);
    throw new Error("unexpected corrupt artifact URL " + url);
  }, async () => {
    const response = await call("download_artifact", { artifact_id: 102, page: 1 });
    assert.match(JSON.stringify(response), /workspace_log_manifest_integrity_mismatch/);
  });

  const unsafeZip = storedZipEntries([["../evil.log", "nope"]]);
  await withFetch(async (url) => {
    if (String(url).endsWith("/actions/artifacts/103")) return json({ id: 103, name: "generic-artifact", size_in_bytes: unsafeZip.length, expired: false });
    if (String(url).endsWith("/actions/artifacts/103/zip")) return new Response(unsafeZip);
    throw new Error("unexpected unsafe artifact URL " + url);
  }, async () => {
    const response = await call("download_artifact", { artifact_id: 103, page: 1 });
    assert.match(JSON.stringify(response), /artifact_zip_entry_name_invalid/);
  });

  await withFetch(async (url) => {
    if (String(url).endsWith("/actions/artifacts/104")) return json({ id: 104, name: "generic-artifact", size_in_bytes: 31 * 1024 * 1024, expired: false });
    throw new Error("archive size cap must reject before downloading ZIP");
  }, async () => {
    const response = await call("download_artifact", { artifact_id: 104, page: 1 });
    assert.match(JSON.stringify(response), /artifact_archive_size_out_of_range/);
  });
});

test("download_artifact caps individual and aggregate ZIP expansion", async () => {
  const perEntryZip = deflatedZipEntries([["large.log", Buffer.alloc(6 * 1024 * 1024 + 1, 0x61)]]);
  await withFetch(async (url) => {
    if (String(url).endsWith("/actions/artifacts/105")) return json({ id: 105, name: "generic-large-entry", size_in_bytes: perEntryZip.length, expired: false });
    if (String(url).endsWith("/actions/artifacts/105/zip")) return new Response(perEntryZip);
    throw new Error("unexpected per-entry artifact URL " + url);
  }, async () => {
    const response = await call("download_artifact", { artifact_id: 105, page: 1 });
    assert.match(JSON.stringify(response), /artifact_zip_entry_too_large/);
  });

  const content = Buffer.alloc(5 * 1024 * 1024, 0x62);
  const totalZip = deflatedZipEntries(Array.from({ length: 5 }, (_, index) => ["large-" + index + ".log", content]));
  await withFetch(async (url) => {
    if (String(url).endsWith("/actions/artifacts/106")) return json({ id: 106, name: "generic-large-total", size_in_bytes: totalZip.length, expired: false });
    if (String(url).endsWith("/actions/artifacts/106/zip")) return new Response(totalZip);
    throw new Error("unexpected total artifact URL " + url);
  }, async () => {
    const response = await call("download_artifact", { artifact_id: 106, page: 1 });
    assert.match(JSON.stringify(response), /artifact_zip_total_uncompressed_too_large/);
  });
});

test("download_artifact rejects ZIPs with more than 64 entries", async () => {
  const zip = storedZipEntries(Array.from({ length: 65 }, (_, index) => ["entry-" + index + ".txt", "x"]));
  await withFetch(async (url) => {
    if (String(url).endsWith("/actions/artifacts/107")) return json({ id: 107, name: "workspace-exec-too-many-entries", size_in_bytes: zip.length, expired: false });
    if (String(url).endsWith("/actions/artifacts/107/zip")) return new Response(zip);
    throw new Error("unexpected oversized-entry-count artifact URL " + url);
  }, async () => {
    const response = await call("download_artifact", { artifact_id: 107, page: 1 });
    assert.match(JSON.stringify(response), /artifact_zip_entry_count_exceeded/);
  });
});

async function assertWorkspaceManifestRejected(id, manifestFiles, expectedError) {
  const name = "command-0-stdout.log";
  const content = "one\ntwo";
  const digest = createHash("sha256").update(content).digest("hex");
  const manifest = JSON.stringify({ version: 1, files: manifestFiles({ name, size_bytes: Buffer.byteLength(content), total_lines: 2, sha256: digest }) });
  const zip = storedZipEntries([[name, content], ["workspace-exec-manifest.json", manifest]]);
  await withFetch(async (url) => {
    if (String(url).endsWith("/actions/artifacts/" + id)) return json({ id, name: "workspace-exec-manifest-tamper", size_in_bytes: zip.length, expired: false });
    if (String(url).endsWith("/actions/artifacts/" + id + "/zip")) return new Response(zip);
    throw new Error("unexpected manifest tamper artifact URL " + url);
  }, async () => {
    const response = await call("download_artifact", { artifact_id: id, page: 1 });
    assert.match(JSON.stringify(response), expectedError);
  });
}

test("download_artifact rejects a tampered manifest file list", async () => {
  await assertWorkspaceManifestRejected(108, (entry) => [{ ...entry, name: "command-9-stdout.log" }], /workspace_log_manifest_file_set_mismatch/);
});

test("download_artifact rejects tampered manifest size_bytes", async () => {
  await assertWorkspaceManifestRejected(109, (entry) => [{ ...entry, size_bytes: entry.size_bytes + 1 }], /workspace_log_manifest_integrity_mismatch/);
});

test("download_artifact rejects tampered manifest total_lines", async () => {
  await assertWorkspaceManifestRejected(110, (entry) => [{ ...entry, total_lines: entry.total_lines + 1 }], /workspace_log_manifest_integrity_mismatch/);
});

test("download_artifact rejects an empty manifest file list", async () => {
  await assertWorkspaceManifestRejected(111, () => [], /workspace_log_manifest_invalid/);
});

test("rerun_failed_jobs invokes the failed-jobs-only endpoint", async () => {
  await withFetch(async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    assert.equal(url.pathname, "/repos/" + REPO + "/actions/runs/123/rerun-failed-jobs");
    assert.equal(init.method, "POST");
    return new Response(null, { status: 201 });
  }, async () => {
    const result = JSON.parse((await call("rerun_failed_jobs", { run_id: 123 })).result.content[0].text);
    assert.equal(result.requested, true);
    assert.equal(result.run_id, 123);
  });
});
test("trusted Runner executor script anchor rejects executable tampering", async () => {
  const path = "scripts/runner-execute-sandbox.mjs";
  const source = readFileSync(new URL("../../../scripts/runner-execute-sandbox.mjs", import.meta.url), "utf8");
  const tampered = source.replace("command_blocked_by_runner_policy", "command_policy_marker_modified");
  assert.notEqual(tampered, source);
  const blobSha = (content) => createHash("sha1").update("blob " + Buffer.byteLength(content) + "\0").update(content).digest("hex");
  const apiResponse = (content) => json({ encoding: "base64", content: Buffer.from(content).toString("base64"), sha: blobSha(content) });
  await withFetch(async (url) => {
    assert.match(String(url), /contents\/scripts\/runner-execute-sandbox\.mjs\?ref=main$/);
    return apiResponse(source);
  }, async () => {
    assert.equal(await repositoryFileSource(GH_TOKEN, REPO, path), source.replace(/\r\n/g, "\n").replace(/\\n/g, "\n"));
  });
  await withFetch(async (url) => {
    assert.match(String(url), /contents\/scripts\/runner-execute-sandbox\.mjs\?ref=main$/);
    return apiResponse(tampered);
  }, async () => {
    await assert.rejects(repositoryFileSource(GH_TOKEN, REPO, path), /trusted_workflow_anchor_mismatch/);
  });
});
test("Workspace Runner dispatch contract matches the real executor cwd and git spawn contract", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  const executor = readFileSync(new URL("../../../scripts/runner-execute-sandbox.mjs", import.meta.url), "utf8");
  const logPolicy = readFileSync(new URL("../../../scripts/runner-log-policy.mjs", import.meta.url), "utf8");
  const collector = readFileSync(new URL("../../../scripts/runner-collect-results.mjs", import.meta.url), "utf8");
  const stage = readFileSync(new URL("../../../scripts/runner-stage-workspace.sh", import.meta.url), "utf8");
  const patchVerifier = readFileSync(new URL("../../../scripts/runner-verify-patch-blob.sh", import.meta.url), "utf8");
  assert.equal(workspaceRunnerSourceContractValid(workflow, executor, logPolicy, collector, stage, patchVerifier), true);
  assert.equal(workspaceRunnerSourceContractValid(workflow.replace('cd "$WORKSPACE_DIR"', 'cd "$RUNNER_TEMP"'), executor, logPolicy, collector, stage, patchVerifier), false);
  assert.equal(workspaceRunnerSourceContractValid(workflow, executor.replace('spawnSync("git", args, {\n    cwd: workspaceDir', 'spawnSync("git", args, {\n    cwd: "/tmp"'), logPolicy, collector, stage, patchVerifier), false);
  // Privileged steps must not fall back to task-branch scripts.
  assert.equal(workspaceRunnerSourceContractValid(workflow.replace("$RUNNER_TEMP/trusted-runner-scripts/runner-collect-results.mjs", "scripts/runner-collect-results.mjs"), executor, logPolicy, collector, stage, patchVerifier), false);
  assert.equal(workspaceRunnerSourceContractValid(workflow.replace('bash "$RUNNER_TEMP/trusted-runner-scripts/runner-stage-workspace.sh"', "bash scripts/runner-stage-workspace.sh"), executor, logPolicy, collector, stage, patchVerifier), false);
  assert.equal(workspaceRunnerSourceContractValid(workflow.replace("$TRUSTED_RUNNER_SCRIPTS/runner-execute-sandbox.mjs", "$WORKSPACE_DIR/scripts/runner-execute-sandbox.mjs"), executor, logPolicy, collector, stage, patchVerifier), false);
});