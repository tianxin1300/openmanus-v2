import test from "node:test";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import assert from "node:assert/strict";
import worker from "../../src/index.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { executeCodeTask } from "../../src/orchestrator/runner.mjs";
import { getProvider } from "../../src/providers/index.mjs";

const REPO = "tianxin1300/openmanus-v2";
const BASE_SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);
const TREE_SHA = "c".repeat(40);
const RUN_URL = "https://github.com/" + REPO + "/actions/runs/51399999999";

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function makeAccessFixture() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const issuer = "https://juheti-open-pages.cloudflareaccess.com";
  const aud = "aud-reg-v2";
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "kid-reg" }));
  const payload = b64url(JSON.stringify({ iss: issuer, aud: [aud], sub: "user-reg", email: "qa@example.com", exp: now + 300 }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(header + "." + payload));
  return { issuer, aud, pubJwk, jwt: header + "." + payload + "." + b64url(sig) };
}

function makeMemoryTasksBinding(envRef) {
  const instances = new Map();
  return {
    idFromName(key) { return key; },
    get(id) {
      if (!instances.has(id)) {
        const store = new Map();
        const state = {
          storage: {
            async get(k) { return store.has(k) ? structuredClone(store.get(k)) : undefined; },
            async put(k, v) { store.set(k, structuredClone(v)); },
            async setAlarm() {},
            async deleteAlarm() {},
          },
        };
        instances.set(id, { state, doObj: null });
      }
      const entry = instances.get(id);
      return {
        fetch(url, init) {
          if (!entry.doObj) entry.doObj = new TaskRecord(entry.state, envRef.env);
          return entry.doObj.fetch(new Request(url, init));
        },
        async runAlarm() {
          if (!entry.doObj) entry.doObj = new TaskRecord(entry.state, envRef.env);
          return entry.doObj.alarm();
        },
      };
    },
  };
}

function makeGithubFake() {
  const files = new Map([["README.md", "# openmanus-v2\n"]]);
  let headSha = BASE_SHA;
  let branchCreated = null;
  const prs = [];
  const toolCalls = [];
  const mcp = {
    async fetch(req) {
      const rpc = await req.json();
      const { name, arguments: args } = rpc.params;
      toolCalls.push(name);
      let result;
      if (name === "get_branch") {
        if (args.branch === "main") result = { name: "main", commit: { sha: BASE_SHA } };
        else if (!branchCreated || args.branch !== branchCreated) result = { name: args.branch, commit: { sha: null } };
        else result = { name: branchCreated, commit: { sha: headSha } };
      } else if (name === "create_branch") {
        branchCreated = args.branch;
        headSha = BASE_SHA;
        result = { ref: "refs/heads/" + args.branch, head_sha: BASE_SHA };
      } else if (name === "get_commit") {
        result = { sha: args.ref, tree: { sha: TREE_SHA } };
      } else if (name === "get_tree") {
        result = {
          truncated: false,
          tree: [...files.entries()].map(([p, c]) => ({ type: "blob", path: p, size: c.length, sha: "e".repeat(40) })),
        };
      } else if (name === "get_file") {
        result = files.get(args.path) ?? "";
      } else if (name === "create_file") {
        files.set(args.path, args.content);
        headSha = NEW_SHA;
        result = { head_sha: NEW_SHA };
      } else if (name === "patch_file") {
        const cur = files.get(args.path) || "";
        files.set(args.path, cur.replace(args.search, args.replace));
        headSha = NEW_SHA;
        result = { head_sha: NEW_SHA };
      } else if (name === "list_runs") {
        result = { workflow_runs: [{ id: 51399999999, head_sha: headSha, status: "completed", conclusion: "success", html_url: RUN_URL }] };
      } else if (name === "list_run_jobs") {
        result = { jobs: [{ id: 1, name: "l1-guardrails", status: "completed", conclusion: "success" }] };
      } else if (name === "list_prs") {
        const headBranch = String(args.head || "").split(":").pop();
        result = prs.filter((p) => p.head?.ref === headBranch);
      } else if (name === "create_pr") {
        const pr = {
          number: 88,
          html_url: "https://github.com/" + REPO + "/pull/88",
          state: "open",
          head: { ref: args.head, sha: headSha },
          base: { ref: args.base || "main", sha: BASE_SHA },
        };
        prs.push(pr);
        result = pr;
      } else {
        throw new Error("unexpected_tool:" + name);
      }
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] },
      });
    },
  };
  return { mcp, toolCalls, prs, files, getBranchName: () => branchCreated };
}

test("regression: acceptance task with deterministic planner steps runs branch -> patch -> verify -> PR -> AWAITING_APPROVAL", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  const auditEvents = [];
  const gh = makeGithubFake();
  const envRef = { env: null };
  const tasksBinding = makeMemoryTasksBinding(envRef);
  let llmCalls = 0;

  try {
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-reg", kty: "RSA" }] });
      }
      llmCalls += 1;
      let content;
      if (llmCalls === 1) {
        content = JSON.stringify({
          steps: [
            { id: "create-branch", title: "创建分支" },
            { id: "add-smoke-note", title: "新增 docs/smoke-acceptance.md 文件" },
            { id: "run-tests", title: "运行测试验证" },
            { id: "create-pr", title: "创建 PR" },
            { id: "wait-approval", title: "等待审批" },
            { id: "deploy-worker", title: "部署 Worker" },
          ],
        });
      } else if (llmCalls === 2) {
        content = JSON.stringify({ readPaths: ["README.md"] });
      } else {
        content = JSON.stringify({
          steps: [{ id: "add-smoke-note", title: "新增 docs/smoke-acceptance.md 文件" }, { id: "create-pr", title: "创建 PR" }],
          patches: [{ action: "create", path: "docs/smoke-acceptance.md", content: "# Acceptance\n\nOK\n" }],
          summary: "Created docs/smoke-acceptance.md",
        });
      }
      return Response.json({ choices: [{ message: { content } }] });
    };

    const env = {
      ...githubAppTestBindings(),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: REPO,
      PROVIDER: "groq",
      GROQ_KEYS: "gsk-key-1",
      MCP_DISPATCH_TOKEN: "mcp-tok",
      TASKS: tasksBinding,
      MY_GITHUB_MCP: gh.mcp,
      AUDIT: {
        idFromName: (k) => k,
        get: () => ({
          async fetch(url, init) {
            auditEvents.push(await new Request(url, init).json());
            return Response.json({ ok: true }, { status: 201 });
          },
        }),
      },
    };
    envRef.env = env;

    const { startTask } = await import("../../src/orchestrator/entry.mjs");
    const { getProvider } = await import("../../src/providers/index.mjs");
    const createRes = await startTask(
      "创建分支在 docs/smoke-acceptance.md 新增验收记录，运行验证，开 PR 并停等审批",
      REPO,
      env,
      { userId: "user-reg", actorId: "user-reg", actorType: "user", authnMethod: "cloudflare-access" },
      getProvider(env),
      { approvalMode: "confirm_each" }
    );
    assert.equal(createRes.status, 202, await createRes.clone().text());
    const created = await createRes.json();
    assert.deepEqual(created.steps.map((s) => s.id), ["server-branch", "add-smoke-note", "server-verification", "server-pr", "server-approval"]);
    assert.equal(created.steps.some((s) => s.id === "create-branch"), false);

    const stub = tasksBinding.get("user-reg\u0000" + REPO + "\u0000" + created.taskId);
    await stub.runAlarm();

    const getRes = await worker.fetch(new Request("https://v2.example/api/tasks/" + created.taskId + "?repo=" + encodeURIComponent(REPO), {
      headers: { "cf-access-jwt-assertion": auth.jwt },
    }), env);
    assert.equal(getRes.status, 200);
    const finalTask = await getRes.json();
    assert.equal(finalTask.status, "AWAITING_APPROVAL");
    assert.equal(finalTask.pr.number, 88);
    assert.equal(finalTask.steps.find((s) => s.id === "server-branch").status, "completed");
    assert.equal(finalTask.steps.find((s) => s.id === "add-smoke-note").status, "completed");
    assert.equal(finalTask.steps.find((s) => s.id === "server-verification").status, "completed");
    assert.equal(finalTask.steps.find((s) => s.id === "server-pr").status, "completed");
    assert.equal(finalTask.steps.find((s) => s.id === "server-approval").status, "in_progress");
    assert.equal(gh.prs.length, 1);
    assert.ok(gh.files.get("docs/smoke-acceptance.md").includes("Acceptance"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("regression: empty patches triggers one provider/key switch retry and succeeds when backup returns patches", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  const auditEvents = [];
  const gh = makeGithubFake();
  const envRef = { env: null };
  const tasksBinding = makeMemoryTasksBinding(envRef);
  const providerCalls = [];

  try {
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      if (s === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-reg", kty: "RSA" }] });
      }
      const isGroq = s.includes("api.groq.com");
      const isOpenRouter = s.includes("openrouter.ai");
      const body = JSON.parse(init.body);
      const sys = body.messages[0]?.content || "";
      providerCalls.push(isGroq ? "groq" : isOpenRouter ? "openrouter" : "other");

      if (sys.includes("Classify the user's intent")) {
        return Response.json({ choices: [{ message: { content: JSON.stringify({ kind: "work" }) } }] });
      }
      if (sys.includes("FILE MODIFICATIONS ONLY")) {
        return Response.json({ choices: [{ message: { content: JSON.stringify({ steps: [{ id: "create-branch", title: "创建分支" }, { id: "update-readme", title: "更新 README.md" }] }) } }] });
      }
      if (sys.includes("readPaths")) {
        return Response.json({ choices: [{ message: { content: JSON.stringify({ readPaths: ["README.md"] }) } }] });
      }
      // Task ranking puts OpenRouter GLM first; it returns empty patches,
      // the switch retry must land on the Groq backup with real patches.
      if (isOpenRouter) {
        return Response.json({ choices: [{ message: { content: JSON.stringify({ patches: [], summary: "no changes generated" }) } }] });
      }
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              patches: [{ action: "patch", path: "README.md", search: "# openmanus-v2", replace: "# openmanus-v2\n\nVerified" }],
              summary: "Updated README.md",
            }),
          },
        }],
      });
    };

    const env = {
      ...githubAppTestBindings(),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: REPO,
      PROVIDER: "groq",
      GROQ_KEYS: "gsk-only-one",
      OPENROUTER_KEYS: "or-backup-key",
      MCP_DISPATCH_TOKEN: "mcp-tok",
      TASKS: tasksBinding,
      MY_GITHUB_MCP: gh.mcp,
      AUDIT: {
        idFromName: (k) => k,
        get: () => ({
          async fetch(url, init) {
            auditEvents.push(await new Request(url, init).json());
            return Response.json({ ok: true }, { status: 201 });
          },
        }),
      },
    };
    envRef.env = env;

    const { startTask } = await import("../../src/orchestrator/entry.mjs");
    const { getProvider } = await import("../../src/providers/index.mjs");
    const createRes = await startTask(
      "更新 README.md 并开 PR",
      REPO,
      env,
      { userId: "user-reg", actorId: "user-reg", actorType: "user", authnMethod: "cloudflare-access" },
      getProvider(env)
    );
    assert.equal(createRes.status, 202);
    const created = await createRes.json();

    const stub = tasksBinding.get("user-reg\u0000" + REPO + "\u0000" + created.taskId);
    await stub.runAlarm();

    const getRes = await worker.fetch(new Request("https://v2.example/api/tasks/" + created.taskId + "?repo=" + encodeURIComponent(REPO), {
      headers: { "cf-access-jwt-assertion": auth.jwt },
    }), env);
    const finalTask = await getRes.json();
    assert.equal(finalTask.status, "AWAITING_APPROVAL");
    assert.equal(finalTask.modelUsed.provider, "groq");
    assert.equal(providerCalls.includes("openrouter"), true);
    assert.equal(providerCalls.includes("groq"), true);
    assert.equal(auditEvents.some((e) => e.type === "task.step.empty_patches_retry"), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("regression: empty patches on both primary and switched provider fails once with human-readable message", async () => {
  const origFetch = globalThis.fetch;
  const gh = makeGithubFake();
  const store = new Map();
  const taskId = "007de4ae000000000000000000000000";
  const savedTask = {
    taskId,
    userId: "u1",
    repo: REPO,
    correlationId: "corr-empty-1",
    status: "CONTEXT_BOUND",
    version: 1,
    instruction: "修改不存在的目标",
    messages: [{ role: "user", content: "修改不存在的目标" }],
    steps: [
      { id: "server-branch", title: "创建工作分支", status: "pending", source: "server" },
      { id: "edit-target", title: "修改目标文件", status: "pending", source: "model" },
      { id: "server-verification", title: "服务端验证", status: "pending", source: "server" },
      { id: "server-pr", title: "创建 Pull Request", status: "pending", source: "server" },
      { id: "server-approval", title: "等待审批", status: "pending", source: "server" },
    ],
    diff: [],
    branch: null,
    pr: null,
    error: null,
    executionContext: {
      version: "v1",
      identity: { tenantId: "u1", userId: "u1", actorId: "u1" },
      authorization: {
        capabilitySet: ["task:read", "task:advance", "audit:append", "provider:invoke", "github:read", "github:branch:create", "github:file:write", "github:checks:read", "github:pr:create"],
        resourceScope: { tenantId: "u1", projectId: REPO, resourceId: taskId },
      },
    },
  };
  store.set("task", savedTask);
  const env = {
    ...githubAppTestBindings(),
    PROVIDER: "groq",
    GROQ_KEYS: "gsk-1",
    OPENROUTER_KEYS: "or-1",
    MCP_DISPATCH_TOKEN: "mcp-tok",
    MY_GITHUB_MCP: gh.mcp,
    TASKS: {
      idFromName: (k) => k,
      get: () => ({
        fetch(url, init) {
          return new TaskRecord({
            storage: {
              async get(k) { return store.has(k) ? structuredClone(store.get(k)) : undefined; },
              async put(k, v) { store.set(k, structuredClone(v)); },
              async setAlarm() {},
              async deleteAlarm() {},
            },
          }, env).fetch(new Request(url, init));
        },
      }),
    },
    AUDIT: { idFromName: (k) => k, get: () => ({ fetch: async () => Response.json({ ok: true }, { status: 201 }) }) },
  };
  const providersHit = [];
  try {
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      providersHit.push(s.includes("openrouter.ai") ? "openrouter" : "groq");
      const body = JSON.parse(init.body);
      const sys = body.messages[0]?.content || "";
      if (sys.includes("readPaths")) return Response.json({ choices: [{ message: { content: JSON.stringify({ readPaths: ["README.md"] }) } }] });
      return Response.json({ choices: [{ message: { content: JSON.stringify({ patches: [], summary: "still empty" }) } }] });
    };
    await executeCodeTask(env, structuredClone(savedTask), getProvider(env));
    const finalTask = store.get("task");
    assert.equal(finalTask.status, "FAILED");
    assert.match(finalTask.error, /未生成.*补丁/);
    assert.match(finalTask.error, /重试一次仍为空/);
    assert.equal(finalTask.error.includes("model_returned_no_patches_for_step"), false);
    assert.equal(providersHit.filter((p) => p === "openrouter").length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});
