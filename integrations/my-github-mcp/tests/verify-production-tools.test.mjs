import { TOOLS } from "../worker.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { compareToolInventory, declaredToolNames } from "../verify-production-tools.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const source = (await readFile(join(directory, "../worker.js"), "utf8")) + "\n" + (await readFile(join(directory, "../operational-tools.js"), "utf8"));

test("source declares exactly 79 unique MCP tools", () => {
  const names = declaredToolNames(source);
  assert.equal(names.length, 79);
  assert.equal(new Set(names).size, 79);
});

test("production inventory must match source names and count exactly", () => {
  const names = declaredToolNames(source);
  const result = compareToolInventory(source, TOOLS);
  assert.equal(result.declared_count, 79);
  assert.equal(result.production_count, 79);
  assert.equal(result.schema_compared_count, 79);
  assert.equal(result.schema_mismatch_count, 0);
  assert.deepEqual([...result.names].sort(), [...names].sort());
});

test("production inventory mismatch fails closed", () => {
  const names = declaredToolNames(source);
  assert.throws(
    () => compareToolInventory(source, names.slice(1).map((name) => ({ name }))),
    /production_tool_inventory_mismatch/
  );
});

test("live verifier requests tools/list with a bearer token and validates the exact source inventory", async () => {
  const names = declaredToolNames(source);
  let request;
  const result = await (await import("../verify-production-tools.mjs")).verifyProductionTools({
    source,
    endpoint: "https://mcp.example.test/mcp",
    token: "fixture-token-never-logged",
    fetchImpl: async (url, init) => {
      request = { url, init };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: "production-tools-list", result: { tools: TOOLS } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  });
  assert.equal(request.url, "https://mcp.example.test/mcp");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.headers.Authorization, "Bearer fixture-token-never-logged");
  assert.equal(JSON.parse(request.init.body).method, "tools/list");
  assert.equal(result.production_count, 79);
});
test("production schema drift in required, enum, additionalProperties, or outputSchema fails closed", () => {
  const live = structuredClone(TOOLS);
  const range = live.find((tool) => tool.name === "get_file_range");
  range.inputSchema.required = ["repo", "path"];
  assert.throws(() => compareToolInventory(source, live), /production_tool_schema_mismatch/);
  const restored = structuredClone(TOOLS);
  const upload = restored.find((tool) => tool.name === "blob_upload_start");
  upload.inputSchema.additionalProperties = true;
  assert.throws(() => compareToolInventory(source, restored), /production_tool_schema_mismatch/);
  const output = structuredClone(TOOLS);
  output.find((tool) => tool.name === "get_file_range").outputSchema.properties.total_lines.type = "string";
  assert.throws(() => compareToolInventory(source, output), /production_tool_schema_mismatch/);
});
test("production schema comparison rejects enum drift and missing outputSchema properties", () => {
  const enumDrift = structuredClone(TOOLS);
  enumDrift.find((tool) => tool.name === "blob_upload_start").inputSchema.properties.encoding.enum = ["utf-8"];
  assert.throws(() => compareToolInventory(source, enumDrift), /production_tool_schema_mismatch/);
  const missingOutput = structuredClone(TOOLS);
  const outputTool = missingOutput.find((tool) => Object.hasOwn(tool, "outputSchema"));
  assert.ok(outputTool, "fixture must include an outputSchema");
  delete outputTool.outputSchema;
  assert.throws(() => compareToolInventory(source, missingOutput), /production_tool_schema_mismatch/);
});
