import test from "node:test";
import assert from "node:assert/strict";
import { extractWorkerVersion } from "../../scripts/cloudflare-postdeploy-smoke.mjs";

test("reads the deployed version ID from the Cloudflare versions envelope", () => {
  assert.equal(extractWorkerVersion({ result: { items: [{ id: "version-123" }] } }), "version-123");
});

test("fails closed when Cloudflare returns no version", () => {
  assert.equal(extractWorkerVersion({ result: { items: [] } }), undefined);
});
