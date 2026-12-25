import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import mcpWorker from "../../integrations/my-github-mcp/worker.js";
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
  assert.match(toml, /service\s*=\s*"openmanus-gateway"/);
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

test("tools/list declares 70 tools with strict schemas and includes the expanded GitHub operations", async () => {
  const env = makeEnv();
  const res = await mcpWorker.fetch(rpc("tools/list"), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  const tools = data.result?.tools || [];
  assert.equal(tools.length, 70, "must expose all 70 tools");

  const names = new Set(tools.map((t) => t.name));
  for (const required of [
    "dispatch_workflow", "get_task_status", "get_file", "get_file_range", "search_code_context", "list_file_commits", "get_pr_diff", "get_check_status", "batch_patch", "move_file", "create_tag", "create_release", "list_secret_names", "set_secret", "list_variable_names", "set_variable", "download_artifact", "rerun_failed_jobs", "update_file", "patch_file",
    "create_file", "delete_file", "create_branch", "delete_branch", "list_branches",
    "get_branch", "list_commits", "get_commit", "get_tree", "create_tree",
    "create_blob", "create_commit", "update_ref", "compare_commits", "list_prs",
    "get_pr", "create_pr", "update_pr", "close_pr", "merge_pr", "list_pr_files",
    "list_issues", "get_issue", "create_issue", "list_workflows", "list_runs",
    "get_run", "list_run_jobs", "get_job_logs", "cancel_run", "rerun_run",
    "list_releases", "get_release", "list_tags", "get_rate_limit",
    "get_token_permissions", "codespaces_list"
  ]) {
    assert.ok(names.has(required), "missing tool " + required);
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
    const firstText = first.result.content[0].text;
    assert.match(firstText, /^start_line: 1$/m);
    assert.match(firstText, /^end_line: 20$/m);
    assert.match(firstText, new RegExp("^total_lines: " + (lines.length - (lines.at(-1) === "" ? 1 : 0)) + "$", "m"));
    assert.match(firstText, new RegExp("^total_bytes: " + new TextEncoder().encode(source).byteLength + "$", "m"));
    assert.match(firstText, /^truncated: false$/m);
    assert.match(firstText, /^next_start_line: none$/m);
    const firstContent = firstText.split("content:\n")[1];
    assert.deepEqual(firstContent.split("\n"), lines.slice(0, 20).map((line, index) => (index + 1) + ": " + line));
    assert.ok(firstContent.trim().length > 0, "range output must contain file lines");

    const middleStart = 410;
    const middle = await call({
      repo: "tianxin1300/openmanus-v2",
      path: "integrations/my-github-mcp/worker.js",
      branch: "main",
      start_line: middleStart,
      end_line: middleStart + 4,
    });
    assert.equal(middle.error, undefined);
    const middleText = middle.result.content[0].text;
    assert.match(middleText, new RegExp("^start_line: " + middleStart + "$", "m"));
    assert.match(middleText, new RegExp("^end_line: " + (middleStart + 4) + "$", "m"));
    assert.deepEqual(middleText.split("content:\n")[1].split("\n"), lines.slice(middleStart - 1, middleStart + 4).map((line, index) => (middleStart + index) + ": " + line));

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
    const cappedText = cappedBody.result.content[0].text;
    assert.match(cappedText, /^end_line: 3$/m);
    assert.match(cappedText, new RegExp("^total_lines: " + (lines.length - (lines.at(-1) === "" ? 1 : 0)) + "$", "m"));
    assert.match(cappedText, /^truncated: true$/m);
    assert.match(cappedText, /^next_start_line: 4$/m);
    assert.equal(cappedText.split("content:\n")[1].split("\n").length, 3);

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
    const endBeyondEofText = endBeyondEof.result.content[0].text;
    const totalLines = lines.length - (lines.at(-1) === "" ? 1 : 0);
    assert.match(endBeyondEofText, /^start_line: 1$/m);
    assert.match(endBeyondEofText, new RegExp("^end_line: " + totalLines + "$", "m"));
    assert.match(endBeyondEofText, new RegExp("^total_lines: " + totalLines + "$", "m"));
    assert.match(endBeyondEofText, /^truncated: false$/m);
    assert.match(endBeyondEofText, /^next_start_line: none$/m);
    assert.equal(endBeyondEofText.split("content:\n")[1].split("\n").length, totalLines);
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
    const rangeText = rangeBody.result.content[0].text;
    assert.match(rangeText, /^start_line: 1$/m);
    assert.match(rangeText, /^end_line: 1$/m);
    assert.match(rangeText, /^1: # OpenManus V2$/m);
    assert.ok(rangeText.includes("# OpenManus V2"), "external range result must include non-empty line content");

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
