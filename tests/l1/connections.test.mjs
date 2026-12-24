import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { addAuthorizedRepository, getConnections, removeAuthorizedRepository } from "../../src/orchestrator/connections.mjs";

function makeSettingsNamespace() {
  const records = new Map();
  return {
    idFromName: (name) => name,
    get: (name) => ({
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const path = new URL(req.url).pathname;
        if (path.endsWith("/settings/read")) return Response.json(records.get(name) || null);
        if (path.endsWith("/settings/write") && req.method === "POST") {
          const value = await req.json();
          records.set(name, structuredClone(value));
          return Response.json(value);
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    }),
  };
}

function makeEnv({ github = true, cloudflare = true } = {}) {
  const env = {
    AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2",
    CF_ACCOUNT_ID: "account-test",
    CF_WORKER_NAME: "openmanus-v2",
    CF_VERSION_METADATA: { id: "version-runtime" },
    TASKS: makeSettingsNamespace(),
  };
  const auditEvents = [];
  env.AUDIT = {
    idFromName: (name) => name,
    get: () => ({
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (new URL(req.url).pathname.endsWith("/append")) {
          auditEvents.push(await req.json());
          return Response.json({ ok: true });
        }
        return Response.json({ events: auditEvents });
      },
    }),
  };
  env.auditEvents = auditEvents;
  if (github) {
    env.MCP_DISPATCH_TOKEN = "mcp-secret-test";
    env.MY_GITHUB_MCP = {
      fetch: async (request) => {
        const rpc = await request.json();
        assert.equal(rpc.method, "tools/call");
        assert.equal(rpc.params.name, "get_token_permissions");
        const repo = rpc.params.arguments.repo;
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                identity: { login: "tianxin1300" },
                repository: { full_name: repo, permissions: { admin: true, push: true, pull: true } },
              }),
            }],
          },
        });
      },
    };
  }
  if (cloudflare) env.CLOUDFLARE_API_TOKEN = "cloudflare-secret-test";
  return env;
}

const user = { userId: "user-1", actorId: "user-1", actorType: "user" };

test("connection status uses live GitHub permission probe and Cloudflare deployment read-back", async () => {
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /workers\/scripts\/openmanus-v2\/deployments/);
    assert.equal(init.headers.Authorization, "Bearer cloudflare-secret-test");
    return Response.json({
      success: true,
      result: { deployments: [{ id: "deployment-1", created_on: "2026-12-24T00:00:00Z", versions: [{ version_id: "version-live", percentage: 100 }] }] },
    });
  };
  try {
    const response = await getConnections(env, user);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.github.status, "connected");
    assert.equal(data.github.account, "tianxin1300");
    assert.equal(data.github.bindingLength, "mcp-secret-test".length);
    assert.equal(data.github.repositoryPermission.push, true);
    assert.equal(data.cloudflare.status, "connected");
    assert.equal(data.cloudflare.bindingLength, "cloudflare-secret-test".length);
    assert.equal(data.cloudflare.deploymentWriteVerification, "not_individually_verified_by_read_only_probe");
    assert.equal(data.cloudflare.versionId, "version-live");
    assert.equal(JSON.stringify(data).includes("mcp-secret-test"), false);
    assert.equal(JSON.stringify(data).includes("cloudflare-secret-test"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("adding a repository requires live GitHub Push/Admin role metadata and persists in user settings", async () => {
  const env = makeEnv();
  const request = new Request("https://v2.example/api/connections/repos", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: "tianxin1300/second-repo" }),
  });
  const response = await addAuthorizedRepository(request, env, user);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.added, true);
  assert.equal(env.auditEvents[0].type, "github.repository.authorized");
  assert.deepEqual(data.allowedRepos, ["tianxin1300/openmanus-v2", "tianxin1300/second-repo"]);
});

test("removing a repository persists the reduced allowlist and moves active repo safely", async () => {
  const env = makeEnv();
  await addAuthorizedRepository(new Request("https://v2.example/api/connections/repos", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: "tianxin1300/second-repo" }),
  }), env, user);
  const response = await removeAuthorizedRepository(
    new URL("https://v2.example/api/connections/repos?repo=tianxin1300/second-repo"),
    env,
    user
  );
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.allowedRepos, ["tianxin1300/openmanus-v2"]);
  assert.equal(env.auditEvents[1].type, "github.repository.revoked");
});

test("repository changes fail closed when the audit writer is unavailable", async () => {
  const env = makeEnv();
  env.AUDIT = undefined;
  const response = await addAuthorizedRepository(new Request("https://v2.example/api/connections/repos", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: "tianxin1300/second-repo" }),
  }), env, user);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "audit_unavailable");
});

test("missing credentials are reported as needs_setup, never as connected", async () => {
  const env = makeEnv({ github: false, cloudflare: false });
  const response = await getConnections(env, user);
  const data = await response.json();
  assert.equal(data.github.status, "needs_setup");
  assert.equal(data.cloudflare.status, "needs_setup");
});

test("homepage plugin entry shows only GitHub and Cloudflare authorization, never MCP tool names", async () => {
  const tools = await readFile(new URL("../../frontend/js/tools-sheet.mjs", import.meta.url), "utf8");
  const settings = await readFile(new URL("../../frontend/js/settings-sheet.mjs", import.meta.url), "utf8");
  const appCard = await readFile(new URL("../../frontend/js/github-app-card.mjs", import.meta.url), "utf8");
  const githubApp = await readFile(new URL("../../src/orchestrator/github-app.mjs", import.meta.url), "utf8");
  const api = await readFile(new URL("../../frontend/js/api.mjs", import.meta.url), "utf8");
  const home = await readFile(new URL("../../frontend/js/home.mjs", import.meta.url), "utf8");
  const fixture = await readFile(new URL("../../frontend/js/fixture.mjs", import.meta.url), "utf8");
  assert.match(tools, /GitHub 服务端凭据/);
  assert.match(tools, /Cloudflare 服务端凭据/);
  assert.match(tools, /api\.testConnections\(\)/);
  assert.match(tools, /凭据来源/);
  assert.match(tools, /配置位置/);
  assert.doesNotMatch(tools, /已连接|重新验证授权|GitHub 仓库授权|Cloudflare 部署授权/);
  assert.doesNotMatch(tools, /api\.plugins\(\)|mcp\.tools|工具清单/);
  assert.match(api, /connections: \(\) => request\("\/api\/connections"\)/);
  assert.doesNotMatch(api, /plugins:\s*\(\)\s*=>\s*request\("\/api\/plugins"\)/);
  assert.doesNotMatch(settings, /已连接|GitHub 仓库授权|Cloudflare 部署授权|重新验证授权/);
  assert.match(settings, /Worker 环境绑定/);
  assert.match(appCard, /重新选择仓库/);
  assert.ok(appCard.includes("installationSettingsUrl"));
  assert.ok(githubApp.includes("https://github.com/settings/installations/"));
  assert.match(appCard, /visibilitychange/);
  assert.ok(appCard.includes('window.addEventListener("focus", refreshOnReturn)'));
  assert.match(appCard, /产品内二次选择/);
  assert.match(appCard, /解除本产品绑定/);
  assert.match(appCard, /不会卸载 GitHub App/);
  assert.match(home, /connectionsRes\?\.github\?\.status === "connected"/);
  assert.doesNotMatch(home, /Number\(pluginsCount\) > 0/);
  assert.doesNotMatch(fixture, /pluginsCount:\s*54|toolCount:\s*54/);
});