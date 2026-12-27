import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyProductionTools, declaredToolNames, compareToolInventory } from "../verify-production-tools.mjs";
import { TOOLS } from "../worker.js";
import { inspectVerificationSecret } from "../manage-verify-secret.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const workflow = await readFile(join(directory, "../../../.github/workflows/deploy-mcp-worker.yml"), "utf8");
const worker = await readFile(join(directory, "../worker.js"), "utf8");
const operational = await readFile(join(directory, "../operational-tools.js"), "utf8");
const fullSource = worker + "\n" + operational;

test("stale-secret preflight exposes presence only", async () => {
  const result = await inspectVerificationSecret({
    accountId: "09ed899db903b3657d82a62425f6afec",
    apiToken: "fixture-api-token",
    fetchImpl: async (url, init) => {
      assert.equal(init.method, "GET");
      assert.match(url, /\/workers\/scripts\/my-github-mcp\/secrets$/);
      return new Response(JSON.stringify({ success: true, result: [{ name: "MCP_VERIFY_TOKEN", type: "secret_text" }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  });
  assert.deepEqual(result, { status: "present", secret_name: "MCP_VERIFY_TOKEN" });
});

test("stale-secret preflight reports absence without attempting a mutation", async () => {
  const result = await inspectVerificationSecret({
    accountId: "09ed899db903b3657d82a62425f6afec",
    apiToken: "fixture-api-token",
    fetchImpl: async (url, init) => {
      assert.equal(init.method, "GET");
      return new Response(JSON.stringify({ success: true, result: [{ name: "MCP_DISPATCH_TOKEN", type: "secret_text" }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  });
  assert.deepEqual(result, { status: "absent", secret_name: "MCP_VERIFY_TOKEN" });
});

test("production deployment orders code, stale-secret cleanup, fresh secret, verification, cleanup, then rollback", () => {
  const steps = [
    "Inspect for a leftover verification token before deployment",
    "Capture exact previous production Version",
    "Deploy the MCP Worker from this repository and directory only",
    "Wait for the code-only Worker deployment to reach 100 percent",
    "Remove any leftover verification token and confirm absence",
    "Confirm the clean code version is active after stale-token cleanup",
    "Generate and provision a fresh verification token after Worker deployment",
    "Wait for the secret-backed version and verify production tools/list",
    "Remove temporary verification token and confirm absence before any rollback",
    "Roll back only after cleanup is confirmed and the previous version had no stale token"
  ];
  const positions = steps.map(step => workflow.indexOf(`- name: ${step}`));
  assert.ok(positions.every(position => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.match(workflow, /id: cleanup\n\s+if: always\(\)/);
  assert.match(workflow, /steps\.cleanup\.outcome == 'success'.*steps\.stale\.outputs\.present == 'false'/);
  assert.doesNotMatch(workflow, /rollback_and_fail/);
});

test("tools/list verifier retries transient 401 until the newly provisioned binding propagates", async () => {
  const names = declaredToolNames(fullSource);
  let attempts = 0;
  const report = await verifyProductionTools({
    source: fullSource,
    endpoint: "https://mcp.example.test/mcp",
    token: "fixture-only-token",
    maxAttempts: 3,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      attempts++;
      if (attempts === 1) return new Response("Unauthorized", { status: 401 });
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: "production-tools-list",
        result: { tools: TOOLS }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  assert.equal(attempts, 2);
  assert.equal(report.declared_count, 79);
  assert.equal(report.production_count, 79);
  assert.equal(report.schema_compared_count, 79);
  assert.equal(report.schema_mismatch_count, 0);
});

test("tools/list verifier fails closed after propagation retry budget is exhausted", async () => {
  let attempts = 0;
  await assert.rejects(() => verifyProductionTools({
    source: worker,
    endpoint: "https://mcp.example.test/mcp",
    token: "fixture-only-token",
    maxAttempts: 2,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      attempts++;
      return new Response("Unauthorized", { status: 401 });
    }
  }), /production_tools_list_http_401/);
  assert.equal(attempts, 2);
});
test("tools/list schema parity rejects nested required, enum, and additionalProperties drift", () => {
  const cases = [
    (tools) => {
      const target = tools.find((tool) => Array.isArray(tool.inputSchema?.required) && tool.inputSchema.required.length > 0);
      assert.ok(target, "a tool with required inputs must exist");
      target.inputSchema.required[0] = "__schema_drift__";
    },
    (tools) => {
      const target = tools.find((tool) => Object.values(tool.inputSchema?.properties || {}).some((schema) => Array.isArray(schema.enum) && schema.enum.length > 0));
      assert.ok(target, "an enum-bearing input property must exist");
      const property = Object.values(target.inputSchema.properties).find((schema) => Array.isArray(schema.enum) && schema.enum.length > 0);
      property.enum[0] = "__schema_drift__";
    },
    (tools) => {
      const target = tools.find((tool) => tool.inputSchema && typeof tool.inputSchema === "object");
      assert.ok(target);
      target.inputSchema.additionalProperties = !target.inputSchema.additionalProperties;
    }
  ];
  for (const mutate of cases) {
    const production = structuredClone(TOOLS);
    mutate(production);
    assert.throws(() => compareToolInventory(fullSource, production, TOOLS), /production_tool_schema_mismatch/);
  }
});
