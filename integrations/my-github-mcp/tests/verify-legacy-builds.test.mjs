import test from "node:test";
import assert from "node:assert/strict";
import { verifyLegacyBuildsDisconnected } from "../verify-legacy-builds.mjs";

test("legacy Builds API preflight requires config 404 and an empty trigger list", async () => {
  const requests = [];
  const report = await verifyLegacyBuildsDisconnected({
    accountId: "account-fixture",
    token: "fixture-token-never-log",
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      if (requests.length === 1) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    }
  });
  assert.deepEqual(report, { config_status: 404, triggers_status: 200, trigger_count: 0 });
  assert.equal(requests[0].url, "https://api.cloudflare.com/client/v4/accounts/account-fixture/builds/workers/my-github-mcp");
  assert.equal(requests[1].url, "https://api.cloudflare.com/client/v4/accounts/account-fixture/builds/workers/my-github-mcp/triggers");
  assert.equal(requests[0].init.method, "GET");
  assert.equal(requests[0].init.headers.Authorization, "Bearer fixture-token-never-log");
});

test("legacy Builds config still present fails closed", async () => {
  await assert.rejects(verifyLegacyBuildsDisconnected({
    accountId: "account-fixture", token: "fixture-token",
    fetchImpl: async () => new Response(JSON.stringify({ success: true, result: {} }), { status: 200 })
  }), /legacy_workers_builds_config_expected_404_got_200/);
});

test("any remaining legacy trigger fails closed", async () => {
  let call = 0;
  await assert.rejects(verifyLegacyBuildsDisconnected({
    accountId: "account-fixture", token: "fixture-token",
    fetchImpl: async () => ++call === 1
      ? new Response("{}", { status: 404 })
      : new Response(JSON.stringify({ success: true, result: [{ id: "legacy-trigger" }] }), { status: 200 })
  }), /legacy_workers_builds_triggers_not_empty/);
});

test("missing Cloudflare credentials fail before API requests", async () => {
  let called = false;
  await assert.rejects(verifyLegacyBuildsDisconnected({
    accountId: "account-fixture", token: "", fetchImpl: async () => { called = true; }
  }), /cloudflare_account_id_or_api_token_missing/);
  assert.equal(called, false);
});
