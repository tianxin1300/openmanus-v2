import test from "node:test";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import assert from "node:assert/strict";
import worker from "../../src/index.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { taskObjectKey } from "../../src/workflow/task-store.mjs";
import { requiresDeployment } from "../../src/tools/github.mjs";

const ISSUER = "https://juheti-open-pages.cloudflareaccess.com";
const AUD = "aud-approve-merge";
const KID = "kid-approve-merge";
const REPO = "tianxin1300/openmanus-v2";

function b64url(bytes) { return Buffer.from(bytes).toString("base64url"); }

async function makeSignedUserToken() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: KID, kty: "RSA" };
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID }));
  const payload = b64url(JSON.stringify({ iss: ISSUER, aud: [AUD], sub: "user-approve-1", email: "owner@example.com", exp: now + 300 }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(header + "." + payload));
  return { jwt: header + "." + payload + "." + b64url(sig), publicJwk };
}

function makeHarness({ initialTask, mergeHandler }) {
  const doStores = new Map();
  const auditEvents = [];
  const mcpCalls = [];

  function getDoState(key) {
    if (!doStores.has(key)) {
      const m = new Map();
      doStores.set(key, {
        storage: {
          get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : undefined),
          put: async (k, v) => m.set(k, structuredClone(v)),
          setAlarm: async () => {},
        },
      });
    }
    return doStores.get(key);
  }

  const key = taskObjectKey(initialTask.userId, initialTask.repo, initialTask.taskId);
  getDoState(key).storage.put("task", initialTask);

  const env = {
    ...githubAppTestBindings(),
    CF_ACCESS_TEAM_DOMAIN: ISSUER,
    CF_ACCESS_AUD: AUD,
    AUTH_ALLOWED_REPOS: REPO,
    MCP_DISPATCH_TOKEN: "test-mcp-token",
    ASSETS: { fetch: async () => new Response("asset") },
    TASKS: {
      idFromName: (k) => k,
      get: (k) => ({ fetch: (url, init) => new TaskRecord(getDoState(k), env).fetch(new Request(url, init)) }),
    },
    AUDIT: {
      idFromName: (k) => k,
      get: () => ({
        async fetch(url, init) {
          auditEvents.push(await new Request(url, init).json());
          return Response.json({ ok: true }, { status: 201 });
        },
      }),
    },
    MY_GITHUB_MCP: {
      async fetch(request) {
        const rpc = await request.json();
        const { name, arguments: args } = rpc.params;
        mcpCalls.push({ name, args });
        if (name === "dispatch_workflow") return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ dispatched: true }) }] } });
        if (name === "merge_pr") {
          const res = await mergeHandler(args);
          if (res?.isError) {
            return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: res.message }] } });
          }
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(res) }] } });
        }
        throw new Error("unexpected_mcp_tool:" + name);
      },
    },
  };
  return { env, auditEvents, mcpCalls, getTask: () => getDoState(key).storage.get("task") };
}

function awaitingTask(taskId, diffPath) {
  return {
    taskId,
    userId: "user-approve-1",
    repo: REPO,
    correlationId: "corr-" + taskId,
    status: "AWAITING_APPROVAL",
    version: 5,
    instruction: "Test approve merge for " + diffPath,
    messages: [{ role: "user", content: "Test approve merge" }],
    steps: [
      { id: "edit-step", title: "Modify " + diffPath, status: "completed", source: "model" },
      { id: "server-verification", title: "服务端验证", status: "completed", source: "server" },
      { id: "server-pr", title: "创建 Pull Request", status: "completed", source: "server" },
      { id: "server-approval", title: "等待审批", status: "in_progress", source: "server" },
    ],
    diff: [{ path: diffPath, status: "added", before: "", after: "content\n" }],
    branch: "code/task-" + taskId.slice(0, 12),
    headSha: "a".repeat(40),
    ci: { status: "completed", conclusion: "success", headSha: "a".repeat(40), runId: 123, runUrl: "https://github.com/" + REPO + "/actions/runs/123" },
    pr: { number: 31, url: "https://github.com/" + REPO + "/pull/31" },
    error: null,
  };
}

test("requiresDeployment classifies docs-only vs V2 runtime code paths", () => {
  assert.equal(requiresDeployment(["docs/hello.md"]), false);
  assert.equal(requiresDeployment(["README.md", "docs/guide.md"]), false);
  assert.equal(requiresDeployment(["src/orchestrator/tasks.mjs"]), true);
  assert.equal(requiresDeployment(["docs/note.md", "frontend/js/app.mjs"]), true);
});

test("approve rejects missing, pending, failed and stale-head CI evidence before any merge side effect", async () => {
  const { jwt, publicJwk } = await makeSignedUserToken();
  const cases = [
    { name: "missing", ci: null },
    { name: "pending", ci: { status: "pending", conclusion: "pending", headSha: "a".repeat(40) } },
    { name: "failed", ci: { status: "completed", conclusion: "failure", headSha: "a".repeat(40) } },
    { name: "stale-head", ci: { status: "completed", conclusion: "success", headSha: "b".repeat(40) } },
  ];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { if (String(url) === ISSUER + "/cdn-cgi/access/certs") return Response.json({ keys: [publicJwk] }); throw new Error("unexpected_fetch:" + url); };
  try {
    for (const item of cases) {
      const task = { ...awaitingTask("task-ci-" + item.name, "docs/hello.md"), ci: item.ci };
      const harness = makeHarness({ initialTask: task, mergeHandler: () => ({ merged: true, sha: "f".repeat(40) }) });
      const response = await worker.fetch(new Request("https://v2.example/api/tasks/" + task.taskId + "/approve?repo=" + encodeURIComponent(REPO), { method: "POST", headers: { "cf-access-jwt-assertion": jwt }, body: "{}" }), harness.env);
      assert.equal(response.status, 409, item.name);
      assert.equal((await response.json()).error, "ci_not_green", item.name);
      assert.equal(harness.mcpCalls.some((call) => call.name === "merge_pr"), false, item.name);
      assert.equal((await harness.getTask()).approvedAt ?? null, null, item.name);
    }
  } finally { globalThis.fetch = origFetch; }
});

test("approve merges docs-only PR directly to DELIVERED 4/4 without needing deploy", async () => {
  const { jwt, publicJwk } = await makeSignedUserToken();
  const mergeSha = "f".repeat(40);
  const harness = makeHarness({
    initialTask: awaitingTask("task-docs-1", "docs/hello.md"),
    mergeHandler: () => ({ merged: true, sha: mergeSha, message: "Pull Request successfully merged" }),
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === ISSUER + "/cdn-cgi/access/certs") return Response.json({ keys: [publicJwk] });
    throw new Error("unexpected_fetch:" + url);
  };
  try {
    const res = await worker.fetch(new Request("https://v2.example/api/tasks/task-docs-1/approve?repo=" + encodeURIComponent(REPO), {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt },
      body: "{}",
    }), harness.env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "DELIVERED");
    assert.equal(body.merged, true);
    assert.equal(body.mergeSha, mergeSha);
    assert.equal(body.needsDeploy, false);
    assert.equal(harness.mcpCalls.filter((c) => c.name === "merge_pr").length, 1);

    const saved = await harness.getTask();
    assert.equal(saved.status, "DELIVERED");
    assert.equal(saved.mergeSha, mergeSha);
    assert.equal(saved.steps.every((s) => s.status === "completed"), true);

    const deployRes = await worker.fetch(new Request("https://v2.example/api/tasks/task-docs-1/deploy?repo=" + encodeURIComponent(REPO), {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt },
      body: "{}",
    }), harness.env);
    assert.equal(deployRes.status, 409);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("approve merges V2 code PR with needsDeploy=true and keeps separate deploy request", async () => {
  const { jwt, publicJwk } = await makeSignedUserToken();
  const mergeSha = "e".repeat(40);
  const harness = makeHarness({
    initialTask: awaitingTask("task-code-1", "src/orchestrator/tasks.mjs"),
    mergeHandler: () => ({ merged: true, sha: mergeSha, message: "Pull Request successfully merged" }),
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === ISSUER + "/cdn-cgi/access/certs") return Response.json({ keys: [publicJwk] });
    throw new Error("unexpected_fetch:" + url);
  };
  try {
    const res = await worker.fetch(new Request("https://v2.example/api/tasks/task-code-1/approve?repo=" + encodeURIComponent(REPO), {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt },
      body: "{}",
    }), harness.env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "DELIVERED");
    assert.equal(body.mergeSha, mergeSha);
    assert.equal(body.needsDeploy, true);

    const depRes = await worker.fetch(new Request("https://v2.example/api/tasks/task-code-1/deploy?repo=" + encodeURIComponent(REPO), {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt },
      body: "{}",
    }), harness.env);
    assert.equal(depRes.status, 202);
    const depBody = await depRes.json();
    assert.equal(depBody.deployRequested, true);
    assert.equal(depBody.status, "pending");
    assert.equal(depBody.source, "task-deploy");
    assert.equal(harness.mcpCalls.some((c) => c.name === "dispatch_workflow"), true);
    assert.equal(harness.auditEvents.some((e) => e.type === "task.deploy.requested"), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("merge failure returns real error and keeps task in AWAITING_APPROVAL for retry", async () => {
  const { jwt, publicJwk } = await makeSignedUserToken();
  let failFirst = true;
  const mergeSha = "9".repeat(40);
  const harness = makeHarness({
    initialTask: awaitingTask("task-fail-1", "docs/hello.md"),
    mergeHandler: () => {
      if (failFirst) {
        failFirst = false;
        return { isError: true, message: "Pull Request is not mergeable (405)" };
      }
      return { merged: true, sha: mergeSha, message: "Pull Request successfully merged" };
    },
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === ISSUER + "/cdn-cgi/access/certs") return Response.json({ keys: [publicJwk] });
    throw new Error("unexpected_fetch:" + url);
  };
  try {
    const failRes = await worker.fetch(new Request("https://v2.example/api/tasks/task-fail-1/approve?repo=" + encodeURIComponent(REPO), {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt },
      body: "{}",
    }), harness.env);
    assert.equal(failRes.status, 409);
    const failBody = await failRes.json();
    assert.equal(failBody.error, "pr_merge_failed");
    assert.match(failBody.message, /not mergeable/);
    assert.equal(failBody.status, "AWAITING_APPROVAL");

    const stillAwaiting = await harness.getTask();
    assert.equal(stillAwaiting.status, "AWAITING_APPROVAL");
    assert.equal(stillAwaiting.approvedAt ?? null, null);
    assert.equal(stillAwaiting.mergeSha ?? null, null);

    // Retry after conflict resolves succeeds.
    const okRes = await worker.fetch(new Request("https://v2.example/api/tasks/task-fail-1/approve?repo=" + encodeURIComponent(REPO), {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt },
      body: "{}",
    }), harness.env);
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.status, "DELIVERED");
    assert.equal(okBody.mergeSha, mergeSha);
  } finally {
    globalThis.fetch = origFetch;
  }
});
