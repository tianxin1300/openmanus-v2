import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto, createHash } from "node:crypto";
import { authorizeDirectMainWrite } from "../direct-main-write-approval.mjs";

globalThis.crypto ||= webcrypto;
const credential = "approval_" + "x".repeat(48);
const hash = createHash("sha256").update(credential).digest("hex");
const now = 1798344000000;
const config = (patch = {}) => JSON.stringify({ grants: [{
  id: "incident-main-write",
  repo: "tianxin1300/openmanus-v2",
  operation: "direct_main_write",
  expires_at: Math.floor(now / 1000) + 600,
  credential_sha256: hash,
  ...patch,
}] });

test("accepts only the matching repository, operation, credential and live expiry", async () => {
  const grant = await authorizeDirectMainWrite({
    repo: "tianxin1300/openmanus-v2", credential,
    env: { DIRECT_MAIN_WRITE_APPROVALS: config() }, now,
  });
  assert.equal(grant.grantId, "incident-main-write");
  assert.equal(grant.operation, "direct_main_write");
});

test("rejects missing credentials, mismatches and expired grants", async () => {
  const env = { DIRECT_MAIN_WRITE_APPROVALS: config() };
  await assert.rejects(() => authorizeDirectMainWrite({ repo: "tianxin1300/openmanus-v2", credential: "", env, now }), /credential_required/);
  await assert.rejects(() => authorizeDirectMainWrite({ repo: "other/repo", credential, env, now }), /approval_denied/);
  await assert.rejects(() => authorizeDirectMainWrite({ repo: "tianxin1300/openmanus-v2", credential, env: { DIRECT_MAIN_WRITE_APPROVALS: config({ expires_at: Math.floor(now / 1000) }) }, now }), /approval_denied/);
});

test("fails closed for malformed or missing server-side approval configuration", async () => {
  await assert.rejects(() => authorizeDirectMainWrite({ repo: "tianxin1300/openmanus-v2", credential, env: {}, now }), /not_configured/);
  await assert.rejects(() => authorizeDirectMainWrite({ repo: "tianxin1300/openmanus-v2", credential, env: { DIRECT_MAIN_WRITE_APPROVALS: "not-json" }, now }), /config_invalid/);
});
