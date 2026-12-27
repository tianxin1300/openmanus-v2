// Entry-level tests for dispatch_workflow / git_ops / get_task_status.
//
// These drive the real worker.fetch entry (bearer auth -> context minting ->
// handler -> Relay dispatch POST) with only the GitHub API mocked, then feed
// the captured Relay inputs into the Relay workflow's own inline Python
// validator. That is the layer that used to reject these tools (missing
// task_id, unbound repo, forwarding to a nonexistent gateway bridge).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import worker from "../worker.js";

const TOKEN = "dispatch-entry-test-token";
const GH_TOKEN = "github-entry-test-token";
const REPO = "tianxin1300/openmanus-v2";
const HEAD = "a".repeat(40);

const repoFile = (path) => readFileSync(new URL("../../../" + path, import.meta.url), "utf8");
const blobSha = (content) => createHash("sha1").update("blob " + Buffer.byteLength(content) + "\0").update(content).digest("hex");

function env(overrides = {}) {
  return {
    MCP_DISPATCH_TOKEN: TOKEN,
    GATEWAY_GITHUB_TOKEN: GH_TOKEN,
    MCP_ALLOWED_REPOSITORIES: JSON.stringify([REPO]),
    ...overrides,
  };
}

function rpc(name, args, headers = {}) {
  return new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: name, method: "tools/call", params: { name, arguments: args } }),
  });
}

// GitHub API mock: serves the real workflow/script sources for the dispatch
// contract anchors, records the Relay dispatch POST, and reports correlated
// Relay/target runs as completed. `state.dispatched` captures the Relay body.
function githubMock(state) {
  return async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const path = url.pathname;
    const method = init.method || "GET";
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    state.calls.push(method + " " + path);

    const contents = path.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/);
    if (contents && method === "GET") {
      const filePath = contents[1].split("/").map(decodeURIComponent).join("/");
      const content = repoFile(filePath);
      return json({ encoding: "base64", content: Buffer.from(content).toString("base64"), sha: blobSha(content) });
    }
    if (path.endsWith("/pulls/17")) {
      return json({ state: "open", head: { ref: "feature/git-ops", sha: HEAD, repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } } });
    }
    if (path.endsWith("/protection")) return json({ message: "Not Found" }, 404);
    if (path.endsWith("/branches/main")) return json({ commit: { sha: "b".repeat(40) } });
    if (path.endsWith("/git/ref/heads/main")) return json({ object: { sha: HEAD } });
    if (path.includes("/git/ref/tags/")) return json({ message: "Not Found" }, 404);
    if (path.endsWith("/actions/workflows/controlled-workflow-dispatch-relay.yml/dispatches") && method === "POST") {
      state.dispatched = JSON.parse(init.body);
      return new Response(null, { status: 204 });
    }
    const runs = path.match(/\/actions\/workflows\/([^/]+)\/runs$/);
    if (runs) {
      if (!state.dispatched) return json({ workflow_runs: [] });
      const requestId = state.dispatched.inputs.request_id;
      const isRelay = runs[1] === "controlled-workflow-dispatch-relay.yml";
      return json({ workflow_runs: [{
        id: isRelay ? 501 : 502, status: "completed", conclusion: "success",
        display_title: "Dispatch " + requestId, head_sha: HEAD,
        html_url: "https://github.com/" + REPO + "/actions/runs/" + (isRelay ? 501 : 502),
      }] });
    }
    if (/\/actions\/runs\/\d+\/jobs$/.test(path)) {
      return json({ jobs: [{ id: 1, name: "dispatch", status: "completed", conclusion: "success", steps: [] }] });
    }
    if (path.includes("/artifacts")) return json({ artifacts: [] });
    throw new Error("unexpected GitHub API call " + method + " " + path);
  };
}

async function withGithub(state, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = githubMock(state);
  try { return await fn(); } finally { globalThis.fetch = original; }
}

// Run the Relay workflow's own inline Python validator against captured
// inputs, with its GitHub API calls faked (same technique as
// tests/l1/workflow-dispatch-relay.test.mjs).
function runRelayValidator(targetWorkflow, targetInputs, requestId) {
  const relay = repoFile(".github/workflows/controlled-workflow-dispatch-relay.yml");
  const marker = "          python3 - <<'PY'\n";
  const start = relay.indexOf(marker);
  assert.ok(start >= 0, "Relay must contain its inline Python validator");
  const bodyStart = start + marker.length;
  const end = relay.indexOf("\n          PY", bodyStart);
  const script = relay.slice(bodyStart, end).split("\n").map((line) => line.startsWith("          ") ? line.slice(10) : line).join("\n");
  const bootstrap = `
import json, urllib.request
captured_dispatch = []
class FakeResponse:
    def __init__(self, status, payload): self.status, self.payload = status, payload
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self): return json.dumps(self.payload).encode()
def fake_urlopen(request, timeout=20):
    url = request.full_url
    method = getattr(request, "method", "GET")
    if method == "POST" and "/dispatches" in url:
        captured_dispatch.append({"url": url, "body": json.loads(request.data or b"{}")})
        return FakeResponse(204, {})
    if "/runs?event=workflow_dispatch" in url:
        return FakeResponse(200, {"workflow_runs": []})
    if url.endswith("/git/ref/heads/main"):
        return FakeResponse(200, {"object": {"sha": "a" * 40}})
    if "/actions/workflows/" in url:
        return FakeResponse(200, {"state": "active", "path": ".github/workflows/" + ${JSON.stringify(targetWorkflow)}})
    raise AssertionError("unexpected relay API URL: " + url)
urllib.request.urlopen = fake_urlopen
exec(${JSON.stringify(script)})
print("captured_dispatch=" + json.dumps(captured_dispatch))
`;
  const stdout = execFileSync("python3", ["-c", bootstrap], {
    encoding: "utf8",
    env: {
      ...process.env,
      CURRENT_REPOSITORY: REPO,
      TRIGGER_ACTOR: "tianxin1300",
      TARGET_WORKFLOW: targetWorkflow,
      TARGET_REF: "main",
      TARGET_INPUTS: JSON.stringify(targetInputs),
      REQUEST_ID: requestId,
      CURRENT_RUN_ID: "999999",
      GITHUB_TOKEN: "relay-test-token",
      GIT_OPS_RELAY_HMAC_SECRET: "ab".repeat(32),
    },
  });
  const line = stdout.split("\n").find((entry) => entry.startsWith("captured_dispatch="));
  assert.ok(line, "relay validator must dispatch the target workflow: " + stdout);
  return JSON.parse(line.slice("captured_dispatch=".length));
}

test("dispatch_workflow entry binds repo through the allowlist and passes Relay validation", async () => {
  const state = { calls: [], dispatched: null };
  const body = await withGithub(state, async () => {
    const response = await worker.fetch(rpc("dispatch_workflow", {
      repo: REPO,
      target_workflow: "ci.yml",
      target_ref: "main",
      target_inputs: { mode: "smoke-only", source: "entry-test", task_id: "task-entry-12345678", expected_merge_sha: "", target_version_id: "" },
    }), env());
    return response.json();
  });
  assert.equal(body.error, undefined, JSON.stringify(body));
  const result = JSON.parse(body.result.content[0].text);
  assert.equal(result.accepted, true);
  assert.equal(result.repository, REPO);
  assert.ok(state.dispatched, "Relay dispatch POST must happen");
  assert.equal(state.dispatched.ref, "main");
  assert.equal(state.dispatched.inputs.target_workflow, "ci.yml");
  assert.match(state.dispatched.inputs.request_id, /^mcp-[0-9a-f]{48}$/);
  const targetInputs = JSON.parse(state.dispatched.inputs.target_inputs);
  assert.equal(targetInputs.request_id, state.dispatched.inputs.request_id);
  const captured = runRelayValidator("ci.yml", targetInputs, state.dispatched.inputs.request_id);
  assert.equal(captured.length, 1);
  assert.ok(captured[0].url.endsWith("/actions/workflows/ci.yml/dispatches"));
});

test("dispatch_workflow rejects non-allowlisted repo, non-main ref and inputs.repo mismatch without dispatching", async () => {
  const cases = [
    [{ repo: "evil-org/secret", target_workflow: "ci.yml", target_ref: "main", target_inputs: { mode: "smoke-only" } }, /repository_not_allowlisted/],
    [{ repo: REPO, target_workflow: "ci.yml", target_ref: "feature/x", target_inputs: { mode: "smoke-only" } }, /dispatch_target_ref_must_be_main/],
    [{ repo: REPO, target_workflow: "workspace-runner.yml", target_ref: "main", target_inputs: { repo: "tianxin1300/other" } }, /repository_outside_authorized_context/],
  ];
  for (const [args, pattern] of cases) {
    const state = { calls: [], dispatched: null };
    const body = await withGithub(state, async () => (await worker.fetch(rpc("dispatch_workflow", args), env())).json());
    assert.match(body.error?.message || "", pattern);
    assert.equal(state.dispatched, null, "must not dispatch: " + JSON.stringify(args));
  }
});

test("git_ops entry mints server-side task_id and passes Relay validation", async () => {
  const state = { calls: [], dispatched: null };
  const body = await withGithub(state, async () => {
    const response = await worker.fetch(rpc("git_ops", {
      repo: REPO, pr_number: 17, source_branch: "feature/git-ops", target_branch: "main", operation: "rebase",
    }), env());
    return response.json();
  });
  assert.equal(body.error, undefined, JSON.stringify(body));
  assert.ok(state.dispatched, "Relay dispatch POST must happen");
  assert.equal(state.dispatched.inputs.target_workflow, "git-ops-runner.yml");
  const targetInputs = JSON.parse(state.dispatched.inputs.target_inputs);
  assert.deepEqual(Object.keys(targetInputs).sort(), [
    "expected_head_sha", "operation", "pr_number", "repo", "request_id",
    "resolutions_json", "source_branch", "target_branch", "task_id", "tool_call_id",
  ]);
  assert.match(targetInputs.task_id, /^task-mcp-[0-9a-f-]{36}$/);
  assert.match(targetInputs.tool_call_id, /^mcp-[0-9a-f]{48}$/);
  assert.equal(targetInputs.tool_call_id, targetInputs.request_id);
  assert.equal(targetInputs.expected_head_sha, HEAD);
  const captured = runRelayValidator("git-ops-runner.yml", targetInputs, state.dispatched.inputs.request_id);
  assert.equal(captured.length, 1);
  assert.ok(captured[0].url.endsWith("/actions/workflows/git-ops-runner.yml/dispatches"));
  // Relay adds its HMAC envelope before dispatching the Runner.
  assert.match(captured[0].body.inputs.signature, /^[0-9a-f]{64}$/);
  assert.equal(captured[0].body.inputs.task_id, targetInputs.task_id);
});

test("get_task_status without a signed context is rejected before any gateway call", async () => {
  let gatewayCalls = 0;
  const body = await (await worker.fetch(
    rpc("get_task_status", { task_id: "task-entry-12345678", repo: REPO }),
    env({ GATEWAY: { fetch: async () => { gatewayCalls++; throw new Error("must_not_call"); } } }),
  )).json();
  assert.match(body.error?.message || "", /signed_task_status_context_required/);
  assert.equal(gatewayCalls, 0);
});

async function signedTaskStatusRequest(args, contextOverrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(TOKEN), "HKDF", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("openmanus-blob-installation-token-v1"), info: new TextEncoder().encode("my-github-mcp-context-token") },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt"],
  );
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, new TextEncoder().encode(GH_TOKEN)));
  const normalize = (value) => Array.isArray(value) ? value.map(normalize)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, normalize(value[k])])) : value;
  const digest = Buffer.from(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(JSON.stringify(normalize({ name: "get_task_status", arguments: args }))))).toString("hex");
  const context = {
    aud: "my-github-mcp", user: "user-1", repo: REPO, task_id: "task-caller-12345678",
    operation: "get_task_status", installation_id: "12345",
    installation_token_ciphertext: Buffer.from(ciphertext).toString("base64url"),
    installation_token_iv: Buffer.from(iv).toString("base64url"),
    request_id: randomUUID(), nonce: randomUUID(), body_sha256: digest,
    iat: now, exp: now + 60, allowedRepos: [REPO], allowed_paths: ["*"],
    ...contextOverrides,
  };
  const payload = Buffer.from(JSON.stringify(context)).toString("base64url");
  const signature = createHmac("sha256", TOKEN).update(payload).digest("base64url");
  return rpc("get_task_status", args, { "X-Openmanus-Context": payload, "X-Openmanus-Signature": signature });
}

function taskStatusEnv(gatewayFetch) {
  const consumed = new Set();
  return env({
    BLOB_UPLOADS: {
      idFromName: (id) => id,
      get: (id) => ({
        fetch: async () => {
          if (consumed.has(id)) return Response.json({ ok: false, error: "signed_nonce_replayed" });
          consumed.add(id);
          return Response.json({ ok: true });
        },
      }),
    },
    GATEWAY: { fetch: gatewayFetch },
  });
}

test("get_task_status forwards the signed user/repo/task scope to the gateway endpoint", async () => {
  let captured = null;
  const args = { task_id: "task-target-12345678", repo: REPO };
  const body = await (await worker.fetch(await signedTaskStatusRequest(args), taskStatusEnv(async (request) => {
    captured = request;
    return Response.json({ ok: true, task_id: args.task_id, repo: REPO, status: "RUNNING" });
  }))).json();
  assert.equal(body.error, undefined, JSON.stringify(body));
  assert.equal(JSON.parse(body.result.content[0].text).status, "RUNNING");
  assert.equal(new URL(captured.url).pathname, "/api/internal/mcp/task-status");
  const claims = JSON.parse(Buffer.from(captured.headers.get("X-Openmanus-Context"), "base64url").toString("utf8"));
  assert.equal(claims.user, "user-1");
  assert.equal(claims.repo, REPO);
  assert.equal(claims.task_id, args.task_id);
  assert.equal(claims.caller_task_id, "task-caller-12345678");
  assert.equal(claims.scope, "task.status.read");
});

test("get_task_status cross-repo args and gateway 404 both surface as task_not_found", async () => {
  let gatewayCalls = 0;
  const crossRepo = await (await worker.fetch(
    await signedTaskStatusRequest({ task_id: "task-target-12345678", repo: "tianxin1300/other" }),
    taskStatusEnv(async () => { gatewayCalls++; return Response.json({ ok: true }); }),
  )).json();
  assert.match(crossRepo.error?.message || "", /^task_not_found$/);
  assert.equal(gatewayCalls, 0);

  const missing = await (await worker.fetch(
    await signedTaskStatusRequest({ task_id: "task-target-12345678", repo: REPO }),
    taskStatusEnv(async () => Response.json({ ok: false, code: "task_not_found" }, { status: 404 })),
  )).json();
  assert.match(missing.error?.message || "", /^task_not_found$/);
});

test("update_file on the default repository uses the generic guarded path, not a gateway bridge", async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = init.method || "GET";
    calls.push(method + " " + url.pathname);
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/protection")) return json({ message: "Not Found" }, 404);
    if (url.pathname.endsWith("/branches/code%2Fentry")) return json({ commit: { sha: HEAD } });
    if (url.pathname.endsWith("/branches/code/entry")) return json({ commit: { sha: HEAD } });
    if (url.pathname === "/repos/" + REPO) return json({ default_branch: "main" });
    if (url.pathname.endsWith("/contents/docs/entry.md")) return json({ sha: "c".repeat(40) });
    if (url.pathname.endsWith("/git/commits/" + HEAD)) return json({ tree: { sha: "b".repeat(40) } });
    if (url.pathname.includes("/git/trees/")) return json({ truncated: false, tree: [{ path: "docs/entry.md", type: "blob", sha: "c".repeat(40), mode: "100644" }] });
    if (url.pathname.endsWith("/git/blobs") && method === "POST") return json({ sha: "d".repeat(40) });
    if (url.pathname.endsWith("/git/trees") && method === "POST") return json({ sha: "e".repeat(40) });
    if (url.pathname.endsWith("/git/commits") && method === "POST") return json({ sha: "f".repeat(40) });
    if (url.pathname.includes("/git/refs/heads/") && method === "PATCH") return json({ ref: "refs/heads/code/entry" });
    throw new Error("unexpected GitHub API call " + method + " " + url.pathname);
  };
  try {
    const body = await (await worker.fetch(rpc("update_file", {
      repo: REPO, branch: "code/entry", path: "docs/entry.md", content: "updated\n",
    }), env({ MCP_DEFAULT_REPO: REPO }))).json();
    assert.equal(body.error, undefined, JSON.stringify(body));
    const result = JSON.parse(body.result.content[0].text);
    assert.equal(result.commit_sha, "f".repeat(40));
    assert.equal(result.branch, "code/entry");
    assert.ok(calls.some((call) => call.startsWith("PATCH ") && call.includes("/git/refs/heads/")));
  } finally {
    globalThis.fetch = original;
  }
});
