import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import mcpWorker, { BlobUploadSession } from "../../integrations/my-github-mcp/worker.js";
import { createHash, createHmac } from "node:crypto";
import { callGithubMcpTool } from "../../src/tools/github.mjs";
const TEST_SECRET = "test-mcp-dispatch-token";
const TEST_GH_TOKEN = "ghp_test_fixture_secret_token_1234567890";
function rpc(method, params = {}, id = 1) {
  return new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_SECRET}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}
function makeEnv(overrides = {}) {
  return {
    MCP_DISPATCH_TOKEN: TEST_SECRET,
    GATEWAY_GITHUB_TOKEN: TEST_GH_TOKEN,
    MCP_ALLOWED_REPOSITORIES: JSON.stringify(["tianxin1300/*"]),
    ...overrides,
  };
}
test("my-github-mcp wrangler config is dedicated and preserves out-of-band secrets", async () => {
  const wranglerPath = new URL("../../integrations/my-github-mcp/wrangler.toml", import.meta.url);
  const toml = await readFile(wranglerPath, "utf8");
  const workerStat = await stat(new URL("../../integrations/my-github-mcp/worker.js", import.meta.url));
  assert.ok(workerStat.isFile(), "worker.js entrypoint must exist");
  assert.match(toml, /^name\s*=\s*"my-github-mcp"$/m);
  assert.match(toml, /^main\s*=\s*"worker\.js"$/m);
  assert.match(toml, /^keep_vars\s*=\s*true$/m);
  assert.match(toml, /service\s*=\s*"openmanus-v2"/);
  const allowlist = toml.match(/^MCP_ALLOWED_REPOSITORIES\s*=\s*'([^']+)'$/m);
  assert.ok(allowlist, "external bearer repository scope must be configured");
  assert.deepEqual(JSON.parse(allowlist[1]), ["tianxin1300/*"]);
  assert.doesNotMatch(toml, /MCP_DISPATCH_TOKEN\s*=/);
  assert.doesNotMatch(toml, /GATEWAY_GITHUB_TOKEN\s*=/);
});
test("my-github-mcp enforces HTTP methods, dispatch token auth, and JSON-RPC 2.0 initialize", async () => {
  const env = makeEnv();
  // Non-POST rejected
  const getRes = await mcpWorker.fetch(new Request("https://mcp.internal/mcp", { method: "GET" }), env);
  assert.equal(getRes.status, 405);
  // Missing token in env returns 503
  const noKeyRes = await mcpWorker.fetch(
    new Request("https://mcp.internal/mcp", { method: "POST", headers: { Authorization: "Bearer bad" } }),
    {}
  );
  assert.equal(noKeyRes.status, 503);
  // Unauthorized token returns 401
  const badTokenRes = await mcpWorker.fetch(
    new Request("https://mcp.internal/mcp", { method: "POST", headers: { Authorization: "Bearer bad" } }),
    env
  );
  assert.equal(badTokenRes.status, 401);
  // Valid query param token allowed
  const queryInit = await mcpWorker.fetch(
    new Request("https://mcp.internal/mcp?token=" + TEST_SECRET, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "init-1", method: "initialize", params: {} }),
    }),
    env
  );
  assert.equal(queryInit.status, 200);
  const initData = await queryInit.json();
  assert.equal(initData.result?.serverInfo?.name, "my-github-mcp");
  assert.equal(initData.result?.protocolVersion, "2024-11-05");
});
test("external MCP handshake compatibility: version negotiation, ping, notifications, token candidates, 401 challenge", async () => {
  const env = makeEnv();
  const post = (body, headers = {}, query = "") => mcpWorker.fetch(new Request("https://mcp.internal/mcp" + query, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }), env);
  const bearer = { Authorization: `Bearer ${TEST_SECRET}` };
  for (const [requested, expected] of [["2024-11-05","2024-11-05"],["2025-03-26","2025-03-26"],["2025-06-18","2025-06-18"],["2099-01-01","2025-03-26"]]) {
    const res = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: requested } }, bearer);
    assert.equal((await res.json()).result.protocolVersion, expected);
  }
  const ping = await post({ jsonrpc: "2.0", id: 2, method: "ping", params: {} }, bearer);
  assert.equal(ping.status, 200); assert.deepEqual((await ping.json()).result, {});
  for (const method of ["notifications/initialized", "notifications/cancelled"]) assert.equal((await post({ jsonrpc: "2.0", method, params: {} }, bearer)).status, 202);
  assert.equal((await post({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, { Authorization: TEST_SECRET })).status, 200);
  assert.equal((await post({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }, { Authorization: "Bearer stale" }, "?access_token=" + TEST_SECRET)).status, 200);
  const denied = await post({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }, { Authorization: "Bearer stale" }, "?token=also-stale");
  assert.equal(denied.status, 401); assert.equal(denied.headers.get("WWW-Authenticate"), "Bearer");
});
test("mcp_auth log records slot name only, secondary hit identified", async () => {
  const env = makeEnv({ MCP_DISPATCH_TOKEN_SECONDARY: "secondary-test-value" });
  const lines = []; const orig = console.log; console.log = (...a) => lines.push(a.join(" "));
  try {
    const res = await mcpWorker.fetch(new Request("https://mcp.internal/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer secondary-test-value", "User-Agent": "openai-mcp/1.0.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }), env);
    assert.equal(res.status, 200);
  } finally { console.log = orig; }
  const entry = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e?.event === "mcp_auth");
  assert.equal(entry?.slot, "secondary"); assert.equal(entry?.ua, "openai-mcp/1.0.0");
  assert.ok(!lines.join(" ").includes("secondary-test-value"));
});
test("tools/list declares 79 tools with strict schemas and includes blob upload operations", async () => {
  const env = makeEnv();
  const res = await mcpWorker.fetch(rpc("tools/list"), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  const tools = data.result?.tools || [];
  assert.equal(tools.length, 79, "must expose all 79 tools");
  const names = new Set(tools.map((t) => t.name));
  for (const required of [
    "dispatch_workflow", "get_task_status", "get_file", "get_file_range", "search_code_context", "list_file_commits", "get_pr_diff", "get_check_status", "batch_patch", "move_file", "create_tag", "create_release", "list_secret_names", "set_secret", "list_variable_names", "set_variable", "download_artifact", "rerun_failed_jobs", "update_file", "patch_file",
    "create_file", "delete_file", "create_branch", "delete_branch", "list_branches",
    "get_branch", "list_commits", "get_commit", "get_tree", "create_tree",
    "create_blob", "blob_upload_start", "blob_upload_append", "blob_upload_finalize", "create_commit", "update_ref", "compare_commits", "list_prs",
    "get_pr", "create_pr", "update_pr", "close_pr", "merge_pr", "list_pr_files",
    "list_issues", "get_issue", "create_issue", "list_workflows", "list_runs",
    "get_run", "list_run_jobs", "get_job_logs", "cancel_run", "rerun_run",
    "list_releases", "get_release", "list_tags", "get_rate_limit",
    "get_token_permissions", "codespaces_list", "git_ops"
  ]) {
    assert.ok(names.has(required), "missing tool " + required);
  }
  for (const name of ["blob_upload_start", "blob_upload_append", "blob_upload_finalize"]) {
    const tool = tools.find((entry) => entry.name === name);
    assert.deepEqual(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.inputSchema.type, "object");
  }

  const rangeTool = tools.find((tool) => tool.name === "get_file_range");
  assert.deepEqual(Object.keys(rangeTool.inputSchema.properties).sort(), ["branch", "end_line", "path", "repo", "start_line"]);
  assert.deepEqual(rangeTool.inputSchema.required, ["repo", "path", "start_line", "end_line"]);
  const expandedTools = [
    "search_code_context", "list_file_commits", "get_pr_diff", "get_check_status",
    "batch_patch", "move_file", "create_tag", "create_release", "list_secret_names",
    "set_secret", "list_variable_names", "set_variable", "download_artifact", "rerun_failed_jobs"
  ];
  for (const name of expandedTools) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, "missing expanded tool " + name);
    assert.match(tool.description, /Risk: (read|write|delete|secret)/);
  }
  assert.match(tools.find((entry) => entry.name === "get_file_range").description, /Risk: read/);
  assert.match(tools.find((entry) => entry.name === "update_issue").description, /Risk: write/);
  const updateIssue = tools.find((entry) => entry.name === "update_issue");
  assert.ok(updateIssue.inputSchema.properties.labels);
  assert.ok(updateIssue.inputSchema.properties.assignees);

  for (const tool of tools) {
    assert.equal(tool.inputSchema?.type, "object");
    assert.equal(tool.inputSchema?.additionalProperties, false);
  }
});

test("get_file_range reads exact lines, reports middle offsets, enforces caps, and rejects out-of-range requests", async () => {
  const env = makeEnv({ MCP_FILE_RANGE_MAX_LINES: "2000" });
  const source = await readFile(new URL("../../integrations/my-github-mcp/worker.js", import.meta.url), "utf8");
  const lines = source.split(/\r?\n/);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    assert.match(url.pathname, /\/contents\/integrations\/my-github-mcp\/worker\.js$/);
    assert.equal(url.searchParams.get("ref"), "main");
    return new Response(source, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
  };
  const call = async (arguments_) => {
    const res = await mcpWorker.fetch(rpc("tools/call", { name: "get_file_range", arguments: arguments_ }), env);
    return res.json();
  };
  try {
    const first = await call({
      repo: "tianxin1300/openmanus-v2",
      path: "integrations/my-github-mcp/worker.js",
      start_line: 1,
      end_line: 20,
    });
    assert.equal(first.error, undefined);
    const firstData = first.result.structuredContent;
    assert.equal(firstData.start_line, 1);
    assert.equal(firstData.end_line, 20);
    assert.equal(firstData.total_lines, lines.length - (lines.at(-1) === "" ? 1 : 0));
    assert.equal(firstData.total_bytes, new TextEncoder().encode(source).byteLength);
    assert.equal(firstData.truncated, false);
    assert.equal(firstData.next_start_line, null);
    assert.deepEqual(firstData.content.split("\n"), lines.slice(0, 20));
    assert.ok(firstData.content.trim().length > 0, "range output must contain file lines");
    assert.deepEqual(JSON.parse(first.result.content[0].text), firstData);

    const middleStart = 410;
    const middle = await call({
      repo: "tianxin1300/openmanus-v2",
      path: "integrations/my-github-mcp/worker.js",
      branch: "main",
      start_line: middleStart,
      end_line: middleStart + 4,
    });
    assert.equal(middle.error, undefined);
    const middleData = middle.result.structuredContent;
    assert.equal(middleData.start_line, middleStart);
    assert.equal(middleData.end_line, middleStart + 4);
    assert.deepEqual(middleData.content.split("\n"), lines.slice(middleStart - 1, middleStart + 4));
    assert.deepEqual(JSON.parse(middle.result.content[0].text), middleData);

    const cappedEnv = { ...env, MCP_FILE_RANGE_MAX_LINES: "3" };
    const cappedRes = await mcpWorker.fetch(rpc("tools/call", {
      name: "get_file_range",
      arguments: {
        repo: "tianxin1300/openmanus-v2",
        path: "integrations/my-github-mcp/worker.js",
        start_line: 1,
        end_line: lines.length + 5,
      },
    }), cappedEnv);
    const cappedBody = await cappedRes.json();
    const cappedData = cappedBody.result.structuredContent;
    assert.equal(cappedData.end_line, 3);
    assert.equal(cappedData.total_lines, lines.length - (lines.at(-1) === "" ? 1 : 0));
    assert.equal(cappedData.truncated, true);
    assert.equal(cappedData.next_start_line, 4);
    assert.equal(cappedData.content.split("\n").length, 3);
    assert.deepEqual(JSON.parse(cappedBody.result.content[0].text), cappedData);

    const outOfRange = await call({
      repo: "tianxin1300/openmanus-v2",
      path: "integrations/my-github-mcp/worker.js",
      start_line: lines.length + 5,
      end_line: lines.length + 6,
    });
    assert.match(outOfRange.error?.message || "", /start_line_out_of_range: file has \d+ lines/);

    const endBeyondEof = await call({
      repo: "tianxin1300/openmanus-v2",
      path: "integrations/my-github-mcp/worker.js",
      start_line: 1,
      end_line: lines.length + 5,
    });
    assert.equal(endBeyondEof.error, undefined);
    const endBeyondEofData = endBeyondEof.result.structuredContent;
    const totalLines = lines.length - (lines.at(-1) === "" ? 1 : 0);
    assert.equal(endBeyondEofData.start_line, 1);
    assert.equal(endBeyondEofData.end_line, totalLines);
    assert.equal(endBeyondEofData.total_lines, totalLines);
    assert.equal(endBeyondEofData.truncated, false);
    assert.equal(endBeyondEofData.next_start_line, null);
    assert.equal(endBeyondEofData.content.split("\n").length, totalLines);
    assert.deepEqual(JSON.parse(endBeyondEof.result.content[0].text), endBeyondEofData);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("external calling direct bearer permits allowed repos and denies non-allowlisted repos", async () => {
  const env = makeEnv();
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    calls.push({ path: url.pathname, query: url.search, method: init.method || "GET" });
    if (url.pathname.includes("/contents/README.md")) {
      return new Response("# OpenManus V2\n", { status: 200, headers: { "content-type": "text/plain" } });
    }
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  };

  try {
    // Reading file in openmanus-v2 succeeds via direct bearer token
    const res = await mcpWorker.fetch(rpc("tools/call", {
      name: "get_file",
      arguments: { repo: "tianxin1300/openmanus-v2", path: "README.md" },
    }), env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.result?.content?.[0]?.text?.includes("# OpenManus V2"));

    const rangeRes = await mcpWorker.fetch(rpc("tools/call", {
      name: "get_file_range",
      arguments: { repo: "tianxin1300/openmanus-v2", path: "README.md", start_line: 1, end_line: 1 },
    }), env);
    const rangeBody = await rangeRes.json();
    assert.equal(rangeBody.error, undefined);
    assert.equal(rangeBody.result.structuredContent.start_line, 1);
    assert.equal(rangeBody.result.structuredContent.end_line, 1);
    assert.equal(rangeBody.result.structuredContent.content, "# OpenManus V2");
    assert.ok(rangeBody.result.content[0].text.includes('"start_line":1'));
    assert.ok(rangeBody.result.content[0].text.includes('"content":"# OpenManus V2"'));
    const rangeData = rangeBody.result.structuredContent;
    assert.equal(rangeData.start_line, 1);
    assert.equal(rangeData.end_line, 1);
    assert.equal(rangeData.content, "# OpenManus V2");
    assert.deepEqual(JSON.parse(rangeBody.result.content[0].text), rangeData);
    assert.ok(rangeData.content.trim().length > 0, "external range result must include non-empty line content");

    // Direct main write rejected
    const mainWrite = await mcpWorker.fetch(rpc("tools/call", {
      name: "update_file",
      arguments: { repo: "tianxin1300/openmanus-v2", branch: "main", path: "README.md", content: "evil" },
    }), env);
    const writeErr = await mainWrite.json();
    assert.match(writeErr.error?.message, /direct_main_write_forbidden/);

    // Non-allowlisted repo denied
    const denyRepo = await mcpWorker.fetch(rpc("tools/call", {
      name: "get_file",
      arguments: { repo: "evil-org/secret-repo", path: "README.md" },
    }), env);
    const denyErr = await denyRepo.json();
    assert.match(denyErr.error?.message, /repository_not_allowlisted/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("V2 server MCP calls remain limited by the requesting user's authorized repositories", async () => {
  const calls = [];
  const env = {
    MCP_DISPATCH_TOKEN: TEST_SECRET,
    MY_GITHUB_MCP: {
      fetch: async (request) => {
        const body = await request.json();
        calls.push(body);
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "authorized V2 repository" }] },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  };

  await assert.rejects(
    () => callGithubMcpTool(
      env,
      "get_file",
      { repo: "tianxin1300/openmanus-v2", path: "README.md" },
      { authorizedRepos: new Set(["acme-org/other-repo"]) },
    ),
    /repository_not_authorized/,
  );
  assert.equal(calls.length, 0, "unauthorized V2 user must be rejected before calling MCP");

  const result = await callGithubMcpTool(
    env,
    "get_file",
    { repo: "tianxin1300/openmanus-v2", path: "README.md" },
    { authorizedRepos: new Set(["tianxin1300/openmanus-v2"]) },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.arguments.repo, "tianxin1300/openmanus-v2");
  assert.equal(result.content[0].text, "authorized V2 repository");
});

test("codespaces_list calls GitHub /user/codespaces and redacts secrets", async () => {
  const env = makeEnv();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === "/user/codespaces") {
      return new Response(JSON.stringify({
        codespaces: [
          { name: "cs-alpha", state: "Available", repository: { full_name: "tianxin1300/openmanus-v2" }, secret: "leak-me" },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const res = await mcpWorker.fetch(rpc("tools/call", { name: "codespaces_list", arguments: {} }), env);
    assert.equal(res.status, 200);
    const body = await res.json();
    const data = JSON.parse(body.result.content[0].text);
    assert.equal(data.status, 200);
    assert.equal(data.count, 1);
    assert.equal(data.codespaces[0].name, "cs-alpha");
    assert.equal(data.codespaces[0].repository, "tianxin1300/openmanus-v2");
    assert.equal(JSON.stringify(data).includes("leak-me"), false, "secrets must be omitted");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("owner-wide bearer scope allows every repository under tianxin1300", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname.includes("/repos/tianxin1300/another-private-repo/contents/README.md")) {
      return new Response("# Account repository\n", { status: 200, headers: { "content-type": "text/plain" } });
    }
    return new Response("Not Found", { status: 404 });
  };
  try {
    const allowed = await mcpWorker.fetch(rpc("tools/call", {
      name: "get_file",
      arguments: { repo: "tianxin1300/another-private-repo", path: "README.md" },
    }), makeEnv());
    const allowedBody = await allowed.json();
    assert.ok(allowedBody.result?.content?.[0]?.text?.includes("# Account repository"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("owner-wide bearer scope rejects repositories owned by other accounts", async () => {
  const denied = await mcpWorker.fetch(rpc("tools/call", {
    name: "get_file",
    arguments: { repo: "acme-org/workspace-demo", path: "README.md" },
  }), makeEnv());
  const deniedBody = await denied.json();
  assert.match(deniedBody.error?.message, /repository_not_allowlisted/);
});

test("owner-wide bearer scope fails closed for malformed or invalid configuration formats", async () => {
  for (const invalidScope of ["not-json", JSON.stringify(["tianxin1300/**"]), JSON.stringify(["tianxin1300"]), JSON.stringify([]), JSON.stringify(["tianxin1300/*", "tianxin1300/*"])]) {
    const denied = await mcpWorker.fetch(rpc("tools/call", {
      name: "get_file",
      arguments: { repo: "tianxin1300/another-private-repo", path: "README.md" },
    }), makeEnv({ MCP_ALLOWED_REPOSITORIES: invalidScope }));
    const deniedBody = await denied.json();
    assert.match(deniedBody.error?.message, /repository_not_allowlisted/);
  }
});

test("blob upload tools require signed user/task/repo context and finalize idempotently", async () => {
  const sessions = new Map();
  const namespace = {
    idFromName: (name) => name,
    get: (id) => {
      if (!sessions.has(id)) {
        const values = new Map();
        const storage = {
          get: async (key, type) => {
            const value = values.get(key);
            if (value === undefined) return undefined;
            return type === "arrayBuffer" ? value.slice(0) : value;
          },
          put: async (key, value) => values.set(key, value instanceof ArrayBuffer ? value.slice(0) : value),
          delete: async (key) => values.delete(key),
          deleteAll: async () => values.clear(),
          setAlarm: async () => {},
        };
        sessions.set(id, new BlobUploadSession({ storage }));
      }
      const session = sessions.get(id);
      return { fetch: (url, init) => session.fetch(new Request(url, init)) };
    },
  };
  const env = makeEnv({ BLOB_UPLOADS: namespace });
  const repo = "tianxin1300/openmanus-v2";
  const signedRpc = async (name, args, taskId) => {
    const now = Math.floor(Date.now() / 1000);
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
    const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(k => [k, normalize(value[k])])) : value;
    const bodyHash = createHash("sha256").update(JSON.stringify(normalize({ name, arguments: args }))).digest("hex");
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const material = await crypto.subtle.importKey("raw", Buffer.from(TEST_SECRET), "HKDF", false, ["deriveKey"]);
    const aesKey = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: Buffer.from("openmanus-blob-installation-token-v1"), info: Buffer.from("my-github-mcp-context-token") }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from("installation-token-fixture"));
    const context = {
      aud: "my-github-mcp", iat: now, exp: now + 60, repo, user: "user-1", installation_id: "42",
      installation_token_ciphertext: Buffer.from(cipher).toString("base64url"), installation_token_iv: Buffer.from(iv).toString("base64url"),
      task_id: taskId, request_id: "request-12345678", nonce: crypto.randomUUID(), body_sha256: bodyHash, allowed_paths: [],
    };
    const payload = Buffer.from(JSON.stringify(context)).toString("base64url");
    const signature = createHmac("sha256", TEST_SECRET).update(payload).digest("base64url");
    return new Request("https://mcp.internal/mcp", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + TEST_SECRET, "X-Openmanus-Context": payload, "X-Openmanus-Signature": signature },
      body: JSON.stringify(body),
    });
  };
  const call = async (name, args, taskId = "task-blob-1") => {
    const res = await mcpWorker.fetch(await signedRpc(name, args, taskId), env);
    const data = await res.json();
    if (data.error) return { error: data.error.message };
    return JSON.parse(data.result.content[0].text);
  };

  // Direct bearer (no signed gateway context) must not start an upload.
  const direct = await mcpWorker.fetch(rpc("tools/call", {
    name: "blob_upload_start",
    arguments: { repo, total_size: 3, purpose: "patch", encoding: "utf-8" },
  }), env);
  assert.match((await direct.json()).error?.message, /direct_bearer_tool_not_supported|signed_upload_context_required/);

  const content = "abc";
  const started = await call("blob_upload_start", { repo, total_size: 3, purpose: "patch", encoding: "utf-8" });
  assert.match(started.upload_id || "", /^blob-upload-[0-9a-f-]{36}$/, JSON.stringify(started));
  assert.equal((await call("blob_upload_append", { repo, upload_id: started.upload_id, sequence: 0, chunk: "a" })).received_size, 1);
  // Same user and repo but a different signed task cannot touch the session.
  assert.match((await call("blob_upload_append", { repo, upload_id: started.upload_id, sequence: 1, chunk: "b" }, "task-blob-2")).error, /upload_not_found/);
  assert.equal((await call("blob_upload_append", { repo, upload_id: started.upload_id, sequence: 1, chunk: "bc" })).received_size, 3);

  const expectedSha = createHash("sha1").update(Buffer.concat([Buffer.from("blob 3\0"), Buffer.from(content)])).digest("hex");
  let githubCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    githubCalls += 1;
    assert.equal(String(url), "https://api.github.com/repos/" + repo + "/git/blobs");
    assert.deepEqual(JSON.parse(init.body), { content: Buffer.from(content).toString("base64"), encoding: "base64" });
    return Response.json({ sha: expectedSha });
  };
  try {
    const finalized = await call("blob_upload_finalize", { repo, upload_id: started.upload_id });
    assert.deepEqual(finalized, { upload_id: started.upload_id, sha: expectedSha, size_bytes: 3, idempotent: false });
    const again = await call("blob_upload_finalize", { repo, upload_id: started.upload_id });
    assert.deepEqual(again, { upload_id: started.upload_id, sha: expectedSha, size_bytes: 3, idempotent: true });
    assert.equal(githubCalls, 1, "idempotent finalize must not recreate the blob");

  } finally {
    globalThis.fetch = originalFetch;
  }
});
