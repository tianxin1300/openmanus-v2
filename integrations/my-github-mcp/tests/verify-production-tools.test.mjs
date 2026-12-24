import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { compareToolInventory, declaredToolNames } from "../verify-production-tools.mjs";

const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), "../worker.js"), "utf8");

test("source declares exactly 70 unique MCP tools", () => {
  const names = declaredToolNames(source);
  assert.equal(names.length, 70);
  assert.equal(new Set(names).size, 70);
});

test("production inventory must match source names and count exactly", () => {
  const names = declaredToolNames(source);
  const result = compareToolInventory(source, names.map((name) => ({ name })));
  assert.equal(result.declared_count, 70);
  assert.equal(result.production_count, 70);
  assert.deepEqual(result.names, names);
});

test("production inventory mismatch fails closed", () => {
  const names = declaredToolNames(source);
  assert.throws(
    () => compareToolInventory(source, names.slice(1).map((name) => ({ name }))),
    /production_tool_inventory_mismatch/
  );
});
