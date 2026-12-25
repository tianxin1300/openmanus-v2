import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ConnectionRecord } from "../../src/workflow/connection-record.mjs";
import worker from "../../src/index.mjs";
import {
  getGitHubAppStatus,
  verifyGitHubAppCredentials,
  startGitHubAppConnection,
  handleGitHubAppCallback,
  updateGitHubAppRepositories,
  disconnectGitHubApp,
  githubAppAccess,
  githubAppAccessForTask,
  clearGithubAppAccessCache,
} from "../../src/orchestrator/github-app.mjs";
const user = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };
const origin = "https://openmanus-v2.tianxinyuan881.workers.dev";
function makeConnectionsNamespace() {
  const objects = new Map();
  return {
    idFromName: (name) => name,
    get(name) {
      if (!objects.has(name)) {
        const values = new Map();
        const storage = {
          get: async (key) => structuredClone(values.get(key)),
          put: async (key, value) => values.set(key, structuredClone(value)),
          delete: async (key) => values.delete(key),
          setAlarm: async () => {},
          deleteAlarm: async () => {},
          transaction: async (callback) => callback({
            get: async (key) => structuredClone(values.get(key)),
            delete: async (key) => values.delete(key),
          }),
        };
        const instance = new ConnectionRecord({ storage });
        objects.set(name, instance);
      }
      return {
        fetch: (input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          return objects.get(name).fetch(request);
        },
      };
    },
  };
}
function makeAudit() {
  const events = [];
  return {
    events,
    namespace: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          if (new URL(request.url).pathname.endsWith("/append")) {
            events.push(await request.json());
            return Response.json({ ok: true });
          }
          return Response.json({ events });
        },
      }),
    },
  };
}
async function makePrivateKey() {
  const pair = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary).match(/.{1,64}/g).join("\n");
  return "-----BEGIN " + "PRIVATE KEY" + "-----\n" + base64 + "\n-----END " + "PRIVATE KEY" + "-----";
}
async function makeAccessHeaders(env, principal = user) {
  const pair = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  jwk.kid = "access-test-key";
  env.accessJwks = { keys: [jwk] };
  const encode = (value) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
  };
  const header = encode({ alg: "RS256", typ: "JWT", kid: jwk.kid });
  const payload = encode({
    iss: env.CF_ACCESS_TEAM_DOMAIN,
    aud: env.CF_ACCESS_AUD,
    sub: principal.userId,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const input = header + "." + payload;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(input));
  let binary = "";
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  const token = input + "." + btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
  return { "cf-access-jwt-assertion": token };
}
function makeEnv(repositories) {
  const repositoryState = { current: [...repositories.current] };
  const audit = makeAudit();
  const env = {
    GITHUB_APP_ID: "6239418",
    GITHUB_APP_CLIENT_ID: "Iv23li6nlAA5vJZL4KQE",
    GITHUB_APP_CLIENT_SECRET: "test-" + "client-secret",
    GITHUB_APP_PRIVATE_KEY: "",
    GITHUB_APP_SLUG: "openmanus-gateway-app",
    GITHUB_APP_CALLBACK_URL: origin + "/api/github/app/callback",
    CF_ACCESS_TEAM_DOMAIN: "https://access.example",
    CF_ACCESS_AUD: "access-test-aud",
    CONNECTIONS: makeConnectionsNamespace(),
    AUDIT: audit.namespace,
    auditEvents: audit.events,
  };
  const calls = [];
  env.githubCalls = calls;
  env.setRepositories = (next) => { repositoryState.current = [...next]; };
  env.fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || "GET";
    calls.push({ url: url.toString(), method, redirect: init.redirect });
    if (url.hostname === "access.example" && url.pathname === "/cdn-cgi/access/certs") return Response.json(env.accessJwks || { keys: [] });
    if (url.hostname === "github.com" && url.pathname === "/login/oauth/access_token") {
      const params = new URLSearchParams(init.body || "");
      assert.ok(params.get("code_verifier"), "OAuth code exchange must use PKCE");
      return Response.json({ access_token: "test-user-" + "access-token" });
    }
    if (url.hostname !== "api.github.com") throw new Error("unexpected_fetch_host");
    if (env.githubRedirectStatus) return new Response(null, { status: env.githubRedirectStatus, headers: { Location: "https://attacker.example/redirected" } });
    if (url.pathname === "/app") {
      return Response.json({ id: 6239418, client_id: "Iv23li6nlAA5vJZL4KQE", slug: "openmanus-gateway-app" });
    }
    if (url.pathname === "/user") return Response.json({ id: 219831868, login: "tianxin1300" });
    if (url.pathname === "/user/installations") {
      return Response.json({ installations: [{ id: 193439823, app_id: 6239418 }] });
    }
    if (url.pathname === "/app/installations/193439823" && method === "GET") {
      return Response.json({
        id: 193439823, app_id: 6239418, account: { id: 219831868, login: "tianxin1300" },
        permissions: { contents: "read", actions: "write", metadata: "read" },
      });
    }
    if (url.pathname === "/app/installations/193439823/access_tokens" && method === "POST") {
      return Response.json({
        token: "test-installation-token",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: { contents: "read", actions: "write", metadata: "read" },
      });
    }
    if (url.pathname === "/installation/repositories") {
      return Response.json({ total_count: repositoryState.current.length, repositories: repositoryState.current });
    }
    throw new Error("unexpected_github_api_path:" + url.pathname);
  };
  return env;
}
const initialRepositories = {
  current: [
    { id: 1465838368, full_name: "tianxin1300/openmanus-v2", name: "openmanus-v2", owner: { login: "tianxin1300" }, private: false, default_branch: "main" },
    { id: 1465838369, full_name: "tianxin1300/second-repo", name: "second-repo", owner: { login: "tianxin1300" }, private: false, default_branch: "main" },
  ],
};
async function completeConnection(env, principal = user) {
  const start = await startGitHubAppConnection(new Request(origin + "/api/connections/github/app/start", { method: "POST" }), env, principal);
  assert.equal(start.status, 200, await start.clone().text());
  const installUrl = new URL((await start.json()).authorizeUrl);
  assert.equal(installUrl.origin, "https://github.com");
  assert.equal(installUrl.pathname, "/apps/openmanus-gateway-app/installations/new");
  assert.equal(installUrl.searchParams.get("redirect_url"), origin + "/api/github/app/callback");
  assert.equal(installUrl.searchParams.get("redirect_uri"), origin + "/api/github/app/callback");
  const installationState = installUrl.searchParams.get("state");
  const installationCallback = await handleGitHubAppCallback(new Request(
    origin + "/api/github/app/callback?installation_id=193439823&setup_action=install&state=" + installationState,
  ), env);
  assert.equal(installationCallback.status, 302);
  const oauthUrl = new URL(installationCallback.headers.get("location"));
  assert.equal(oauthUrl.pathname, "/login/oauth/authorize");
  assert.equal(oauthUrl.searchParams.get("code_challenge_method"), "S256");
  const oauthState = oauthUrl.searchParams.get("state");
  const callback = await handleGitHubAppCallback(new Request(
    origin + "/api/github/app/callback?code=one-time-code&state=" + oauthState,
  ), env);
  assert.equal(callback.status, 303);
  return { installUrl, installationState, oauthUrl, callback };
}
test("GitHub App JWT self-check signs with a generated test key and calls the App identity endpoint", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    const response = await verifyGitHubAppCredentials(env, user);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.githubStatus, 200);
    assert.ok(env.githubCalls.some((call) => call.url.endsWith("/app") && call.method === "GET"));
  } finally { globalThis.fetch = originalFetch; }
});
test("GitHub Installation update callback returns to V2 without attempting OAuth", async () => {
  const env = makeEnv(initialRepositories);
  const response = await handleGitHubAppCallback(new Request(
    origin + "/api/github/app/callback?installation_id=193439823&setup_action=update",
  ), env);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), origin + "/?github_app=updated");
  assert.equal(env.githubCalls.length, 0);
});

test("GitHub App installation flow selects repositories, verifies the user, and stores metadata only", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    const { installUrl, installationState, oauthUrl, callback } = await completeConnection(env, user);
    assert.equal(installUrl.searchParams.get("state"), installationState);
    assert.match(installationState, /^[a-f0-9]{64}$/);
    assert.equal(oauthUrl.searchParams.get("redirect_uri"), origin + "/api/github/app/callback");
    assert.match(oauthUrl.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
    const state = installationState;
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get("location"), origin + "/?github_app=connected");
    const stored = await env.CONNECTIONS.get("user:user-1").fetch("https://connection.internal/connection/read");
    const record = await stored.json();
    assert.equal(record.installationId, "193439823");
    assert.equal(record.accountLogin, "tianxin1300");
    assert.deepEqual(record.selectedRepositoryIds, ["1465838368", "1465838369"]);
    assert.equal(record.selectionInitialized, true);
    assert.equal(JSON.stringify(record).includes("test-user-access-token"), false);
    assert.equal(JSON.stringify(record).includes("test-installation-token"), false);
    assert.ok(env.auditEvents.some((event) => event.type === "github.app.connection.started"));
    assert.ok(env.auditEvents.some((event) => event.type === "github.app.connection.completed"));
    const stageNames = env.auditEvents.filter((event) => event.type === "github.app.installation.stage").map((event) => event.payload.stage);
    for (const stage of ["callback_state_validated", "app_identity", "oauth_user_identity", "installation_discovery", "installation_identity", "installation_token", "authorized_repository_list", "connection_persisted"]) assert.ok(stageNames.includes(stage), "missing callback stage " + stage);
    assert.equal(JSON.stringify(env.auditEvents).includes("test-installation-token"), false);
    const replay = await handleGitHubAppCallback(new Request(origin + "/api/github/app/callback?code=one-time-code&state=" + state), env);
    assert.equal(replay.status, 302);
    assert.equal(replay.headers.get("location"), origin + "/?github_app=error");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("GitHub live Installation scope refresh adds new repositories unselected and removes revoked repositories", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    env.setRepositories([
      initialRepositories.current[0],
      { id: 1465838370, full_name: "tianxin1300/third-repo", name: "third-repo", owner: { login: "tianxin1300" }, private: false, default_branch: "main" },
    ]);
    const status = await getGitHubAppStatus(env, user);
    const data = await status.json();
    assert.equal(data.status, "connected");
    assert.deepEqual(data.repositories.map((repo) => repo.fullName), ["tianxin1300/openmanus-v2", "tianxin1300/third-repo"]);
    assert.equal(data.repositories.find((repo) => repo.fullName.endsWith("third-repo")).selected, false);
    assert.deepEqual(data.selectedRepositoryIds, ["1465838368"]);
    assert.ok(env.auditEvents.some((event) => event.type === "github.app.repository_scope.refreshed"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("legacy empty repository selection initializes from the live Installation", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    const stored = await env.CONNECTIONS.get("user:user-1").fetch("https://connection.internal/connection/read");
    const record = await stored.json();
    delete record.selectionInitialized;
    record.selectedRepositoryIds = [];
    await env.CONNECTIONS.get("user:user-1").fetch("https://connection.internal/connection/write", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(record),
    });
    const status = await getGitHubAppStatus(env, user);
    const data = await status.json();
    assert.deepEqual(data.selectedRepositoryIds, ["1465838368", "1465838369"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("an explicitly saved empty repository selection remains empty after refresh", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    const response = await updateGitHubAppRepositories(new Request(origin + "/api/connections/github/app/repositories", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ selectedRepositoryIds: [] }),
    }), env, user);
    assert.equal(response.status, 200);
    const status = await getGitHubAppStatus(env, user);
    const data = await status.json();
    assert.deepEqual(data.selectedRepositoryIds, []);
  } finally { globalThis.fetch = originalFetch; }
});

test("product selection is constrained to the current GitHub Installation scope and audited", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    const denied = await updateGitHubAppRepositories(new Request(origin + "/api/connections/github/app/repositories", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ selectedRepositoryIds: ["999999"] }),
    }), env, user);
    assert.equal(denied.status, 403);
    const allowed = await updateGitHubAppRepositories(new Request(origin + "/api/connections/github/app/repositories", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ selectedRepositoryIds: ["1465838368", "1465838369"] }),
    }), env, user);
    assert.equal(allowed.status, 200);
    assert.ok(env.auditEvents.some((event) => event.type === "github.app.repository_selection.updated"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("repository access denies a repository removed from the live GitHub Installation", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    env.setRepositories([initialRepositories.current[0]]);
    const access = await githubAppAccess(env, user, "tianxin1300/second-repo");
    assert.equal(access.ok, false);
    assert.equal(access.reason, "repository_not_in_live_installation_scope");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("successful GitHub installation authorization is reused within the five-minute TTL and invalidated by selection writes", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    const first = await githubAppAccess(env, user, "tianxin1300/openmanus-v2");
    assert.equal(first.ok, true);
    const afterFirst = env.githubCalls.length;
    const second = await githubAppAccess(env, user, "tianxin1300/openmanus-v2");
    assert.equal(second.ok, true);
    assert.equal(second.token, first.token);
    assert.equal(env.githubCalls.length, afterFirst, "second access should not re-fetch Installation or repository scope");

    const update = await updateGitHubAppRepositories(new Request(origin + "/api/connections/github/app/repositories", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ selectedRepositoryIds: ["1465838368", "1465838369"] }),
    }), env, user);
    assert.equal(update.status, 200);
    const afterUpdate = env.githubCalls.length;
    const third = await githubAppAccess(env, user, "tianxin1300/openmanus-v2");
    assert.equal(third.ok, true);
    assert.ok(env.githubCalls.length > afterUpdate, "selection write must invalidate the cached authorization result");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("task GitHub authorization resolves only the task owner and never falls back to another user Installation", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    await updateGitHubAppRepositories(new Request(origin + "/api/connections/github/app/repositories", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ selectedRepositoryIds: ["1465838368"] }),
    }), env, user);
    const denied = await githubAppAccessForTask(env, { taskId: "task-other", userId: "other-user" }, "tianxin1300/openmanus-v2");
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "github_app_not_connected");
    const owner = await githubAppAccessForTask(env, { taskId: "task-owner", userId: user.userId }, "tianxin1300/openmanus-v2");
    assert.equal(owner.ok, true);
  } finally { globalThis.fetch = originalFetch; }
});

test("local disconnect removes only the V2 binding and never calls GitHub uninstall", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    const result = await disconnectGitHubApp(env, user);
    const data = await result.json();
    assert.equal(data.disconnected, true);
    assert.equal(data.githubInstallationUninstalled, false);
    assert.equal(data.scope, "local_v2_binding_only");
    const stored = await env.CONNECTIONS.get("user:user-1").fetch("https://connection.internal/connection/read");
    assert.equal(await stored.json(), null);
    assert.equal(env.githubCalls.some((call) => call.method === "DELETE"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("task and runner GitHub operations require the task owner's live selected Installation repository", async () => {
  const tasks = await readFile(new URL("../../src/orchestrator/tasks.mjs", import.meta.url), "utf8");
  const entry = await readFile(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8");
  const runner = await readFile(new URL("../../src/orchestrator/runner.mjs", import.meta.url), "utf8");
  const githubTool = await readFile(new URL("../../src/tools/github.mjs", import.meta.url), "utf8");
  assert.match(tasks, /githubAppAccess/);
  assert.match(entry, /githubAppAccess/);
  assert.match(runner, /githubAppAccessForTask/);
  assert.match(githubTool, /rpcMcp/);
});

test("all 18 repositories in the live Installation are returned without truncation", async () => {
  const repositories = Array.from({ length: 18 }, (_, index) => ({
    id: String(1465838368 + index),
    full_name: "tianxin1300/repository-" + String(index + 1).padStart(2, "0"),
    name: "repository-" + String(index + 1).padStart(2, "0"),
    owner: { login: "tianxin1300" }, private: false, default_branch: "main",
  }));
  const env = makeEnv({ current: repositories });
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    const response = await getGitHubAppStatus(env, user);
    const data = await response.json();
    assert.equal(data.status, "connected");
    assert.equal(data.repositories.length, 18);
    assert.deepEqual(data.repositories.map((repo) => repo.fullName), repositories.map((repo) => repo.full_name));
  } finally { globalThis.fetch = originalFetch; }
});

test("GitHub App callback is reachable without a Cloudflare Access JWT and still validates state", async () => {
  const response = await worker.fetch(new Request(origin + "/api/github/app/callback?state=invalid"), {});
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), origin + "/?github_app=error");
});

test("service-token principals cannot create or inspect a human GitHub App connection", async () => {
  const env = makeEnv(initialRepositories); const service = { userId: "service:runner", actorId: "service:runner", actorType: "service", authnMethod: "cloudflare-access-service-token" };
  assert.equal((await getGitHubAppStatus(env, service)).status, 403);
});

test("missing App Secrets never reports a user connection", async () => {
  const env = makeEnv(initialRepositories); env.GITHUB_APP_PRIVATE_KEY = ""; env.GITHUB_APP_CLIENT_SECRET = "";
  const data = await (await getGitHubAppStatus(env, user)).json();
  assert.equal(data.status, "needs_setup"); assert.equal(data.appConfigured, false);
  assert.ok(data.missingBindings.includes("GITHUB_APP_PRIVATE_KEY")); assert.ok(data.missingBindings.includes("GITHUB_APP_CLIENT_SECRET"));
});

test("GitHub App API requests use manual redirects and reject 3xx responses", async () => {
  const env = makeEnv(initialRepositories); env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey(); env.GITHUB_APP_FETCH = env.fetchMock; env.githubRedirectStatus = 302;
  const response = await verifyGitHubAppCredentials(env, user); const data = await response.json();
  assert.equal(response.status, 502); assert.match(data.error, /github_api_redirect_rejected_http_302/);
  assert.equal(env.githubCalls.length, 1); assert.equal(env.githubCalls[0].redirect, "manual");
});

test("connection audit failure blocks GitHub App state creation", async () => {
  const env = makeEnv(initialRepositories); env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey(); env.AUDIT = undefined;
  const result = await startGitHubAppConnection(new Request(origin + "/api/connections/github/app/start", { method: "POST" }), env, user);
  assert.equal(result.status, 503); assert.equal((await result.json()).error, "github_app_connect_start_failed");
});


test("expired GitHub Installation tokens are refreshed once and validation errors stay human-readable", async () => {
  const env = makeEnv(initialRepositories);
  env.GITHUB_APP_PRIVATE_KEY = await makePrivateKey();
  const originalFetch = globalThis.fetch;
  let failNextRepositoryList = false;
  let tokenRequests = 0;
  const baseFetch = env.fetchMock;
  env.fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/app/installations/193439823/access_tokens" && (init.method || "GET") === "POST") tokenRequests += 1;
    if (url.pathname === "/installation/repositories" && failNextRepositoryList) {
      failNextRepositoryList = false;
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    return baseFetch(input, init);
  };
  globalThis.fetch = env.fetchMock;
  try {
    await completeConnection(env, user);
    const before = tokenRequests;
    failNextRepositoryList = true;
    const access = await githubAppAccess(env, user, "tianxin1300/openmanus-v2");
    assert.equal(access.ok, true);
    assert.equal(tokenRequests, before + 1, "a rejected cached token must be replaced with a fresh Installation token");
    assert.equal(access.message, undefined);

    const original = env.fetchMock;
    env.fetchMock = async (input, init = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/installation/repositories") return Response.json({ message: "Resource not accessible" }, { status: 403 });
      return original(input, init);
    };
    globalThis.fetch = env.fetchMock;
    clearGithubAppAccessCache(user.userId, env);
    const denied = await githubAppAccess(env, user, "tianxin1300/openmanus-v2");
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "github_installation_validation_failed");
    assert.match(denied.message, /无权访问|授权范围/);
    assert.doesNotMatch(denied.message, /github_installation_validation_failed|github_api_http_/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
