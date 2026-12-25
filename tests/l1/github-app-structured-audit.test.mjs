import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { githubAppAccess } from "../../src/orchestrator/github-app.mjs";

const user = { userId: "audit-user", actorId: "audit-user", actorType: "user", authnMethod: "cloudflare-access" };

function withAudit(env) {
  const events = [];
  env.AUDIT = {
    idFromName: (name) => name,
    get: () => ({
      async fetch(input, init = {}) {
        if (new URL(input instanceof Request ? input.url : input).pathname.endsWith("/append")) {
          events.push(JSON.parse(init.body));
          return Response.json({ ok: true });
        }
        return Response.json({ events });
      },
    }),
  };
  return events;
}

test("Installation audit records each validation stage and authorized repository decision without credentials", async () => {
  const env = githubAppTestBindings();
  const events = withAudit(env);
  const access = await githubAppAccess(env, user, "tianxin1300/openmanus-v2");
  assert.equal(access.ok, true);
  const stages = events.filter((event) => event.type === "github.app.installation.stage").map((event) => event.payload);
  for (const stage of ["installation_identity", "installation_token", "authorized_repository_list", "repository_scope_refresh", "repository_authorization"]) {
    assert.ok(stages.some((item) => item.stage === stage && item.outcome === "success"), "missing successful stage " + stage);
  }
  const decision = stages.find((item) => item.stage === "repository_authorization");
  assert.equal(decision.installation_id, "193439823");
  assert.equal(decision.repository_full_name, "tianxin1300/openmanus-v2");
  assert.equal(decision.repository_in_authorized_list, true);
  assert.equal(decision.repository_selected, true);
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes("test-installation-token"), false);
  assert.doesNotMatch(serialized, /"(?:token|access_token|authorization|private_key|client_secret)"\s*:/i);
});

test("Installation audit records a failed repository allowlist decision with a stable failure code", async () => {
  const env = githubAppTestBindings();
  const events = withAudit(env);
  const access = await githubAppAccess(env, user, "tianxin1300/not-authorized");
  assert.equal(access.ok, false);
  const decision = events.map((event) => event.payload).find((item) => item.stage === "repository_authorization" && item.outcome === "failure");
  assert.ok(decision);
  assert.equal(decision.installation_id, "193439823");
  assert.equal(decision.repository_full_name, "tianxin1300/not-authorized");
  assert.equal(decision.repository_in_authorized_list, false);
  assert.equal(decision.failure_code, "repository_not_in_live_installation_scope");
  assert.equal(decision.http_status, null);
  assert.equal(JSON.stringify(events).includes("test-installation-token"), false);
});
