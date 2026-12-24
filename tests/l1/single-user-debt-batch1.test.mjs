import assert from "node:assert/strict";
import test from "node:test";
import {
  getGitHubAppStatus,
  handleGitHubAppCallback,
  startGitHubAppConnection,
} from "../../src/orchestrator/github-app.mjs";
import { getBranch, isValidRepoFormat } from "../../src/tools/github.mjs";
import { ConnectionRecord } from "../../src/workflow/connection-record.mjs";

function makeMemoryConnections() {
  const objects = new Map();
  const makeStub = (name) => {
    if (!objects.has(name)) {
      const store = new Map();
      const state = {
        storage: {
          get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
          put: async (k, v) => { store.set(k, structuredClone(v)); },
          delete: async (k) => { store.delete(k); },
          setAlarm: async () => {},
        },
      };
      objects.set(name, new ConnectionRecord(state));
    }
    return { fetch: (req, init) => objects.get(name).fetch(req instanceof Request ? req : new Request(req, init)) };
  };
  return { idFromName: (name) => name, get: (name) => makeStub(name) };
}

function makeAudit() {
  const events = [];
  const stub = {
    fetch: async (req, init) => {
      const r = req instanceof Request ? req : new Request(req, init);
      if (new URL(r.url).pathname.endsWith("/append")) {
        events.push(await r.json());
        return Response.json({ ok: true });
      }
      return Response.json({ events });
    },
  };
  return { events, namespace: { idFromName: (n) => n, get: () => stub } };
}

async function makePrivateKeyPem() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const b64 = Buffer.from(pkcs8).toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN ` + `PRIVATE KEY-----\n${b64}\n-----END ` + `PRIVATE KEY-----`;
}

const aliceUser = {
  userId: "alice", tenantId: "alice", actorId: "alice", actorType: "user", authnMethod: "cloudflare-access",
  capabilitySet: ["task:read", "task:create", "task:advance", "audit:append"],
  resourceScope: { tenantId: "alice", projectId: "*" },
};

function makeBaseEnv(overrides = {}) {
  const audit = makeAudit();
  return {
    CONNECTIONS: makeMemoryConnections(),
    AUDIT: audit.namespace,
    auditEvents: audit.events,
    GITHUB_APP_ID: "6239418",
    GITHUB_APP_CLIENT_ID: "Iv23li6nlAA5vJZL4KQE",
    GITHUB_APP_CLIENT_SECRET: "test-" + "client-secret",
    GITHUB_APP_PRIVATE_KEY: "unused-in-config-tests",
    GITHUB_APP_SLUG: "test-app-slug",
    GITHUB_APP_CALLBACK_URL: "https://custom-host.example/api/github/app/callback",
    MCP_DISPATCH_TOKEN: "test-mcp-token",
    ...overrides,
  };
}

function makeMcpEnv(base, expectedRepo) {
  return {
    ...base,
    MY_GITHUB_MCP: {
      fetch: async (req) => {
        const body = await req.json();
        assert.equal(body.params?.arguments?.repo, expectedRepo);
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { name: "main", commit: { sha: "abc123" } } },
        });
      },
    },
  };
}

test("GITHUB_APP_CALLBACK_URL is read from server config and never falls back silently", async () => {
  const env = makeBaseEnv();
  const statusRes = await getGitHubAppStatus(env, aliceUser);
  const status = await statusRes.json();
  assert.equal(status.appConfigured, true);
  assert.equal(status.status, "not_connected");

  const startRes = await startGitHubAppConnection(
    new Request("https://custom-host.example/api/github/app/connect", { method: "POST" }),
    env,
    aliceUser,
  );
  assert.equal(startRes.status, 200, await startRes.clone().text());
  const startBody = await startRes.json();
  const installUrl = new URL(startBody.authorizeUrl);
  assert.equal(installUrl.searchParams.get("redirect_url"), "https://custom-host.example/api/github/app/callback");
  assert.equal(installUrl.searchParams.get("redirect_uri"), "https://custom-host.example/api/github/app/callback");

  for (const bad of [
    undefined,
    "",
    "http://custom-host.example/api/github/app/callback",
    "https://custom-host.example/wrong/path",
    "https://custom-host.example/api/github/app/callback?extra=1",
    "https://custom-host.example/api/github/app/callback#frag",
  ]) {
    const badEnv = makeBaseEnv({ GITHUB_APP_CALLBACK_URL: bad });
    const badStatusRes = await getGitHubAppStatus(badEnv, aliceUser);
    const badStatus = await badStatusRes.json();
    assert.equal(badStatus.status, "needs_setup");
    assert.equal(badStatus.appConfigured, false);
    assert.ok(badStatus.missingBindings.includes("GITHUB_APP_CALLBACK_URL"));

    const badStartRes = await startGitHubAppConnection(
      new Request("https://custom-host.example/api/github/app/connect", { method: "POST" }),
      badEnv,
      aliceUser,
    );
    assert.equal(badStartRes.status, 503);
    const badStart = await badStartRes.json();
    assert.equal(badStart.error, "github_app_not_configured");
    assert.ok(badStart.missingBindings.includes("GITHUB_APP_CALLBACK_URL"));

    // Callback with missing config redirects cleanly to error instead of using a hardcoded URL
    await badEnv.CONNECTIONS.get("state:" + "a".repeat(64)).fetch(new Request("https://connection.internal/state/put", {
      method: "POST",
      body: JSON.stringify({
        key: "a".repeat(64),
        record: { userId: "alice", phase: "installation", expiresAt: Date.now() + 60000 },
      }),
    }));
    const cbRes = await handleGitHubAppCallback(
      new Request("https://custom-host.example/api/github/app/callback?installation_id=42&state=" + "a".repeat(64)),
      badEnv,
    );
    assert.equal(cbRes.status, 302);
    assert.equal(cbRes.headers.get("location"), "https://custom-host.example/?github_app=error");
  }
});

test("repo validation accepts non-owner accounts within scope and rejects missing or unauthorized scope", async () => {
  assert.equal(isValidRepoFormat("other-org/app-repo"), true);
  assert.equal(isValidRepoFormat("../escape"), false);
  assert.equal(isValidRepoFormat("only-one-part"), false);
  assert.equal(isValidRepoFormat("a/b/c"), false);

  const nonOwnerRepo = "other-org/app-repo";
  const env = makeMcpEnv(makeBaseEnv(), nonOwnerRepo);

  // Authorized via explicit authorizedRepos passes for non-owner account
  const branch = await getBranch(env, nonOwnerRepo, "main", { authorizedRepos: [nonOwnerRepo] });
  assert.equal(branch.commit.sha, "abc123");

  // Missing scope or unauthorized repo fails closed
  await assert.rejects(() => getBranch(env, nonOwnerRepo, "main"), /repository_authorization_scope_required/);
  await assert.rejects(
    () => getBranch(env, "other-org/forbidden", "main", { authorizedRepos: [nonOwnerRepo] }),
    /repository_not_authorized/,
  );
  await assert.rejects(
    () => getBranch(env, "bad/../repo", "main", { authorizedRepos: ["bad/../repo"] }),
    /invalid_repository/,
  );
});

test("task-scoped repo authorization resolves strictly by task.userId (no default owner fallback)", async () => {
  const nonOwnerRepo = "other-org/member-repo";
  const privateKey = await makePrivateKeyPem();
  const base = makeBaseEnv({ GITHUB_APP_PRIVATE_KEY: privateKey });
  const env = makeMcpEnv(base, nonOwnerRepo);

  const writeRes = await env.CONNECTIONS.get("user:member-user").fetch(new Request("https://connection.internal/connection/write", {
    method: "POST",
    body: JSON.stringify({
      version: 1,
      userId: "member-user",
      installationId: "99001122",
      accountId: "777",
      accountLogin: "other-org",
      authorizedRepositoryIds: ["501"],
      selectedRepositoryIds: ["501"],
      repositories: [{ id: "501", fullName: nonOwnerRepo, name: "member-repo", owner: "other-org", selected: true }],
      selectionInitialized: true,
    }),
  }));
  assert.equal(writeRes.status, 200);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = typeof url === "string" ? url : (url?.url || String(url));
    if (u.endsWith("/app/installations/99001122")) {
      return Response.json({ id: 99001122, app_id: 6239418, account: { id: 777, login: "other-org" }, permissions: {} });
    }
    if (u.endsWith("/app/installations/99001122/access_tokens")) {
      return Response.json({ token: "ghs_test_member_token", expires_at: new Date(Date.now() + 3600000).toISOString() });
    }
    if (u.includes("/installation/repositories")) {
      return Response.json({
        total_count: 1,
        repositories: [{ id: 501, full_name: nonOwnerRepo, name: "member-repo", owner: { login: "other-org" }, private: false, default_branch: "main" }],
      });
    }
    throw new Error("unexpected fetch: " + u);
  };
  try {
    // Non-owner task owner succeeds
    const branch = await getBranch(env, nonOwnerRepo, "main", { task: { taskId: "t-1", userId: "member-user" } });
    assert.equal(branch.commit.sha, "abc123");

    // Task missing userId is rejected
    await assert.rejects(
      () => getBranch(env, nonOwnerRepo, "main", { task: { taskId: "t-2" } }),
      /task_owner_missing/,
    );

    // Different user without connection cannot access member-user's repo
    await assert.rejects(
      () => getBranch(env, nonOwnerRepo, "main", { task: { taskId: "t-3", userId: "site-owner" } }),
      /github_app_not_connected/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
