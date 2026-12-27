// /api/internal/mcp/task-status: HMAC service-context endpoint backing the
// MCP get_task_status tool. Lookup is keyed by (user, repo, task_id);
// cross-scope and missing tasks return one identical task_not_found body.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import app from "../../src/index.mjs";
import { handleMcpTaskStatus } from "../../src/orchestrator/mcp-task-status.mjs";
import { callGithubMcpTool } from "../../src/tools/github.mjs";

const TOKEN = "task-status-test-token";
const REPO = "tianxin1300/openmanus-v2";
const TASK_ID = "task-target-12345678";

const taskRecord = {
  userId: "user-1",
  repo: REPO,
  taskId: TASK_ID,
  status: "RUNNING",
  branch: "code/task-target",
  ref: "main",
  threadType: "work",
  instruction: "do the thing",
  summary: "",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T01:00:00.000Z",
};

function makeEnv(records = [taskRecord]) {
  const byKey = new Map(records.map((task) => [task.userId + "\u0000" + task.repo + "\u0000" + task.taskId, task]));
  return {
    MCP_DISPATCH_TOKEN: TOKEN,
    TASKS: {
      idFromName: (name) => name,
      get: (name) => ({
        fetch: async () => Response.json(byKey.get(name) ?? null),
      }),
    },
  };
}

function serviceRequest({ context = {}, body = null, key = TOKEN, bearer = TOKEN } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "my-github-mcp",
    aud: "mcp-task-status",
    scope: "task.status.read",
    method: "POST",
    path: "/api/internal/mcp/task-status",
    iat: now,
    exp: now + 60,
    user: "user-1",
    repo: REPO,
    task_id: TASK_ID,
    caller_task_id: "task-caller-12345678",
    nonce: randomUUID(),
    ...context,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = createHmac("sha256", key).update(payload).digest("base64url");
  return new Request("https://gateway.internal/api/internal/mcp/task-status", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
      "X-Openmanus-Context": payload,
      "X-Openmanus-Signature": signature,
    },
    body: JSON.stringify(body ?? { task_id: claims.task_id }),
  });
}

test("task-status returns the task for the bound user/repo/task scope", async () => {
  const response = await handleMcpTaskStatus(serviceRequest(), makeEnv());
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.task_id, TASK_ID);
  assert.equal(data.repo, REPO);
  assert.equal(data.status, "RUNNING");
  assert.equal(data.branch, "code/task-target");
  // Instruction/summary content is not part of the status surface.
  assert.equal(data.instruction, undefined);
  assert.equal(data.summary, undefined);
});

test("task-status cross-user, cross-repo and missing tasks are one identical not_found", async () => {
  const env = makeEnv();
  const cases = [
    serviceRequest({ context: { user: "user-2" } }),
    serviceRequest({ context: { repo: "tianxin1300/other-repo" } }),
    serviceRequest({ context: { task_id: "task-missing-12345678" } }),
    serviceRequest({ body: { task_id: "task-other-12345678" } }),
  ];
  const bodies = [];
  for (const request of cases) {
    const response = await handleMcpTaskStatus(request, env);
    assert.equal(response.status, 404);
    bodies.push(await response.text());
  }
  assert.ok(bodies.every((body) => body === bodies[0]), "not_found bodies must be identical: " + bodies.join(" | "));
  assert.deepEqual(JSON.parse(bodies[0]), { ok: false, code: "task_not_found" });
});

test("task-status rejects bad bearer, bad signature and expired contexts as unauthorized", async () => {
  const env = makeEnv();
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    serviceRequest({ bearer: "wrong-token" }),
    serviceRequest({ key: "wrong-key" }),
    serviceRequest({ context: { iat: now - 180, exp: now - 120 } }),
    serviceRequest({ context: { scope: "task.status.write" } }),
    new Request("https://gateway.internal/api/internal/mcp/task-status", { method: "POST", body: "{}" }),
  ];
  for (const request of cases) {
    const response = await handleMcpTaskStatus(request, env);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { ok: false, code: "unauthorized" });
  }
});

test("src entry routes POST /api/internal/mcp/task-status without a user session", async () => {
  const response = await app.fetch(serviceRequest(), makeEnv());
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "RUNNING");
});

test("get_task_status via callGithubMcpTool fails closed without a bound task scope", async () => {
  const env = {
    MCP_DISPATCH_TOKEN: TOKEN,
    MY_GITHUB_MCP: { fetch: async () => { throw new Error("must_not_call"); } },
  };
  await assert.rejects(
    callGithubMcpTool(env, "get_task_status", { task_id: TASK_ID, repo: REPO }, { user: { userId: "user-1" }, repo: REPO }),
    /task_status_task_scope_required/,
  );
  const task = { userId: "user-1", taskId: "task-caller-12345678", repo: REPO };
  await assert.rejects(
    callGithubMcpTool(env, "get_task_status", { task_id: TASK_ID, repo: "tianxin1300/other-repo" }, {
      user: { userId: "user-1" }, task, repo: "tianxin1300/other-repo",
    }),
    /task_status_task_scope_required/,
  );
});
