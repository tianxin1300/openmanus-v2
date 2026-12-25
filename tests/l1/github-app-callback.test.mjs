import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { handleGitHubAppCallback, startGitHubAppConnection } from "../../src/orchestrator/github-app.mjs";
import { t } from "../../frontend/js/i18n.mjs";

const origin = "https://openmanus-v2.tianxinyuan881.workers.dev";
const user = { userId: "u1", email: "user@example.com", actorId: "u1", actorType: "user", authnMethod: "cloudflare-access" };

function makeStore() {
  const states = new Map();
  const connections = new Map();
  let stateReads = 0;
  let connectionReads = 0;
  let connectionWrites = 0;
  const auditEvents = [];
  const makeStub = (name) => ({
    async fetch(url, init = {}) {
      const path = new URL(url).pathname;
      if (path.endsWith("/state/put")) {
        states.set(name, JSON.parse(init.body));
        return Response.json({ ok: true });
      }
      if (path.endsWith("/state/consume")) {
        stateReads += 1;
        const val = states.get(name) || null;
        states.delete(name);
        return Response.json(val && val.expiresAt > Date.now() ? val : null);
      }
      if (path.endsWith("/connection/read")) {
        connectionReads += 1;
        return Response.json(connections.get(name) || null);
      }
      if (path.endsWith("/connection/write")) {
        connectionWrites += 1;
        connections.set(name, JSON.parse(init.body));
        return Response.json({ ok: true });
      }
      if (path.endsWith("/append") || path.endsWith("/events")) {
        auditEvents.push(JSON.parse(init.body));
        return Response.json({ ok: true });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  const ns = { idFromName: (n) => n, get: (n) => makeStub(n) };
  return {
    env: {
      CONNECTIONS: ns,
      AUDIT: ns,
      GITHUB_APP_ID: "6239418",
      GITHUB_APP_CLIENT_ID: "Iv23li6nlAA5vJZL4KQE",
      GITHUB_APP_CLIENT_SECRET: "test-secret",
      GITHUB_APP_PRIVATE_KEY: "invalid-key-triggers-failure",
      GITHUB_APP_SLUG: "openmanus-gateway-app",
      GITHUB_APP_CALLBACK_URL: origin + "/api/github/app/callback",
    },
    counts: () => ({ stateReads, connectionReads, connectionWrites }),
    auditEvents,
  };
}

test("setup_action=update redirects to /?github_app=updated without state or DO access", async () => {
  const { env, counts, auditEvents } = makeStore();
  const res = await handleGitHubAppCallback(
    new Request(origin + "/api/github/app/callback?code=d56b971ecc4e1e6af460&installation_id=193439823&setup_action=update&state=" + "a".repeat(64) + "&next=https://evil.example"),
    env,
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), origin + "/?github_app=updated");
  assert.deepEqual(counts(), { stateReads: 0, connectionReads: 0, connectionWrites: 0 });
  assert.equal(auditEvents.length, 0);
});

test("error=access_denied redirects to /?github_app=denied with or without valid state", async () => {
  const noState = makeStore();
  const r1 = await handleGitHubAppCallback(new Request(origin + "/api/github/app/callback?error=access_denied"), noState.env);
  assert.equal(r1.status, 302);
  assert.equal(r1.headers.get("location"), origin + "/?github_app=denied");
  assert.equal(noState.counts().connectionWrites, 0);

  const withState = makeStore();
  const start = await startGitHubAppConnection(new Request(origin + "/api/connections/github/app/start", { method: "POST" }), withState.env, user);
  const { authorizeUrl } = await start.json();
  assert.ok(authorizeUrl, "startGitHubAppConnection must return authorizeUrl");
  const state = new URL(authorizeUrl).searchParams.get("state");
  const r2 = await handleGitHubAppCallback(new Request(origin + "/api/github/app/callback?error=access_denied&state=" + state), withState.env);
  assert.equal(r2.status, 302);
  assert.equal(r2.headers.get("location"), origin + "/?github_app=denied");
  assert.equal(withState.counts().connectionWrites, 0);
  assert.ok(withState.auditEvents.some((e) => e.type === "github.app.connection.denied"));
});

test("missing installation_id, storage outage, and missing config redirect to /?github_app=error", async () => {
  const missingInst = makeStore();
  const start = await startGitHubAppConnection(new Request(origin + "/api/connections/github/app/start", { method: "POST" }), missingInst.env, user);
  const state = new URL((await start.json()).authorizeUrl).searchParams.get("state");
  const r1 = await handleGitHubAppCallback(new Request(origin + "/api/github/app/callback?state=" + state), missingInst.env);
  assert.equal(r1.status, 302);
  assert.equal(r1.headers.get("location"), origin + "/?github_app=error");

  const broken = makeStore();
  broken.env.CONNECTIONS = { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error("down"); } }) };
  const r2 = await handleGitHubAppCallback(new Request(origin + "/api/github/app/callback?state=" + "a".repeat(64)), broken.env);
  assert.equal(r2.status, 302);
  assert.equal(r2.headers.get("location"), origin + "/?github_app=error");

  const uncfg = makeStore();
  const s3 = await startGitHubAppConnection(new Request(origin + "/api/connections/github/app/start", { method: "POST" }), uncfg.env, user);
  const st3 = new URL((await s3.json()).authorizeUrl).searchParams.get("state");
  uncfg.env.GITHUB_APP_CLIENT_SECRET = "";
  const r3 = await handleGitHubAppCallback(new Request(origin + "/api/github/app/callback?installation_id=193439823&state=" + st3), uncfg.env);
  assert.equal(r3.status, 302);
  assert.equal(r3.headers.get("location"), origin + "/?github_app=error");
});

test("oauth exception redirects to /?github_app=error without plain text leak", async () => {
  const { env, auditEvents } = makeStore();
  const start = await startGitHubAppConnection(new Request(origin + "/api/connections/github/app/start", { method: "POST" }), env, user);
  const state = new URL((await start.json()).authorizeUrl).searchParams.get("state");
  const step1 = await handleGitHubAppCallback(new Request(origin + "/api/github/app/callback?installation_id=193439823&state=" + state), env);
  assert.equal(step1.status, 302);
  const oauthState = new URL(step1.headers.get("location")).searchParams.get("state");
  const step2 = await handleGitHubAppCallback(new Request(origin + "/api/github/app/callback?code=bad&state=" + oauthState), env);
  assert.equal(step2.status, 302);
  assert.equal(step2.headers.get("location"), origin + "/?github_app=error");
  assert.ok(auditEvents.some((e) => e.type === "github.app.connection.failed"));
  const failedStage = auditEvents.find((e) => e.type === "github.app.installation.stage" && e.payload.outcome === "failure");
  assert.equal(failedStage.payload.stage, "app_identity");
  assert.equal(failedStage.payload.installation_id, "193439823");
  assert.equal(failedStage.payload.failure_code, "github_app_private_key_invalid");
  assert.doesNotMatch(JSON.stringify(auditEvents), /invalid-key-triggers-failure/);
});

test("frontend repository dialog orders selected first, uses same-tab GitHub link, and restores on all 4 statuses", async () => {
  const tools = await readFile(new URL("../../frontend/js/tools-sheet.mjs", import.meta.url), "utf8");
  const app = await readFile(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");
  const i18n = await readFile(new URL("../../frontend/js/i18n.mjs", import.meta.url), "utf8");
  assert.match(tools, /raw\.filter\(\(r\) => r\.selected\), \.\.\.raw\.filter\(\(r\) => !r\.selected\)/);
  assert.match(tools, /settings\.addEventListener\("click", rememberReturn\)/);
  assert.match(tools, /return \{ open, close, openRepositorySettings \};/);
  assert.doesNotMatch(tools, /settings\.target\s*=\s*"_blank"/);
  assert.match(app, /ghNoticeMap\s*=\s*\{\s*connected:.*updated:.*denied:.*error:/);
  assert.match(app, /toolsSheet\.openRepositorySettings\(ghNotice\)/);
  assert.match(app, /if \(repo\(\) && !allowedRepos\.includes\(repo\(\)\)\) setRepo\(allowedRepos\[0\] \|\| ""\)/);
  for (const key of ["githubStatusConnected", "githubStatusUpdated", "githubStatusDenied", "githubStatusError", "githubStatusRefreshFailed"]) {
    assert.ok(i18n.includes(key + ":"), "missing i18n key " + key);
    assert.notEqual(t(key), key);
  }
});
