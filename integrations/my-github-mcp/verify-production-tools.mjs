import { TOOLS } from "./worker.js";
import { appendFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { readFile } from "node:fs/promises";

export function declaredToolNames(source) {
  const workerStart = source.indexOf("const TOOLS = [");
  const workerEnd = source.indexOf("\n];", workerStart);
  if (workerStart < 0 || workerEnd < 0) throw new Error("source_tool_declaration_not_found");
  const workerBlock = source.slice(workerStart, workerEnd);
  const names = [...workerBlock.matchAll(/\{\s*name:\s*"([^"]+)"/g)].map((match) => match[1]);
  const operationalStart = source.indexOf("export const OPERATIONAL_TOOLS = [");
  if (operationalStart >= 0) {
    const operationalEnd = source.indexOf("\n];", operationalStart);
    if (operationalEnd < 0) throw new Error("operational_tool_declaration_not_found");
    const operationalBlock = source.slice(operationalStart, operationalEnd);
    names.unshift(...[...operationalBlock.matchAll(/\{\s*name:\s*"([^"]+)"/g)].map((match) => match[1]));
  }
  if (!names.length || new Set(names).size !== names.length) {
    throw new Error("source_tool_declaration_invalid_or_duplicate");
  }
  return names;
}

function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function schemaDiff(expected, actual, path = "$") {
  if (stableJson(expected) === stableJson(actual)) return [];
  if (expected && actual && typeof expected === "object" && typeof actual === "object" &&
      !Array.isArray(expected) && !Array.isArray(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    return keys.flatMap((key) => {
      if (!Object.hasOwn(expected, key)) return [path + "." + key + ":unexpected"];
      if (!Object.hasOwn(actual, key)) return [path + "." + key + ":missing"];
      return schemaDiff(expected[key], actual[key], path + "." + key);
    });
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return [path + ":length"];
    return expected.flatMap((value, index) => schemaDiff(value, actual[index], path + "[" + index + "]"));
  }
  return [path + ":value"];
}

export function compareToolInventory(source, productionTools, declaredTools = TOOLS) {
  const declaredNames = declaredToolNames(source);
  if (!Array.isArray(declaredTools) || !Array.isArray(productionTools)) throw new Error("production_tools_list_missing");
  const sourceNames = declaredTools.map((tool) => tool?.name);
  if (sourceNames.some((name) => typeof name !== "string") ||
      new Set(sourceNames).size !== sourceNames.length ||
      sourceNames.length !== declaredNames.length ||
      declaredNames.some((name) => !sourceNames.includes(name))) {
    throw new Error("source_tool_schema_inventory_invalid");
  }
  const actualNames = productionTools.map((tool) => tool?.name);
  if (actualNames.some((name) => typeof name !== "string") || new Set(actualNames).size !== actualNames.length) {
    throw new Error("production_tools_list_invalid_or_duplicate");
  }
  const missing = declaredNames.filter((name) => !actualNames.includes(name));
  const unexpected = actualNames.filter((name) => !declaredNames.includes(name));
  if (actualNames.length !== declaredNames.length || missing.length || unexpected.length) {
    throw new Error(JSON.stringify({
      error: "production_tool_inventory_mismatch",
      declared_count: declaredNames.length,
      production_count: actualNames.length,
      missing,
      unexpected
    }));
  }
  const sourceByName = new Map(declaredTools.map((tool) => [tool.name, tool]));
  const productionByName = new Map(productionTools.map((tool) => [tool.name, tool]));
  const schemaMismatches = [];
  for (const name of declaredNames) {
    const expected = sourceByName.get(name);
    const actual = productionByName.get(name);
    for (const field of ["inputSchema", "outputSchema"]) {
      const expectedHasField = Object.hasOwn(expected, field);
      const actualHasField = Object.hasOwn(actual, field);
      if (expectedHasField !== actualHasField) {
        schemaMismatches.push({ tool: name, field_path: "$." + field + ":property_presence" });
        continue;
      }
      if (!expectedHasField) continue;
      const paths = schemaDiff(expected[field], actual[field], "$." + field);
      for (const path of paths) schemaMismatches.push({ tool: name, field_path: path });
    }
  }
  if (schemaMismatches.length) {
    throw new Error(JSON.stringify({
      error: "production_tool_schema_mismatch",
      declared_count: declaredNames.length,
      production_count: actualNames.length,
      compared_schema_count: declaredNames.length,
      mismatch_count: schemaMismatches.length,
      mismatches: schemaMismatches.slice(0, 100)
    }));
  }
  return {
    declared_count: declaredNames.length,
    production_count: actualNames.length,
    schema_compared_count: declaredNames.length,
    schema_mismatch_count: 0,
    names: actualNames
  };
}
export async function verifyProductionTools({
  source, endpoint, token, fetchImpl = fetch, maxAttempts = 30,
  sleepImpl = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds))
}) {
  if (!endpoint || !token) throw new Error("production_mcp_endpoint_or_token_missing");
  let lastStatus = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "production-tools-list", method: "tools/list", params: {} }),
        signal: AbortSignal.timeout(20000)
      });
    } catch {
      if (attempt === maxAttempts) throw new Error("production_tools_list_unreachable");
      await sleepImpl(2000);
      continue;
    }
    if (!response.ok) {
      lastStatus = response.status;
      if (![401, 429, 500, 502, 503, 504].includes(response.status) || attempt === maxAttempts) {
        throw new Error(`production_tools_list_http_${response.status}`);
      }
      await sleepImpl(2000);
      continue;
    }
    const payload = await response.json();
    if (payload?.error) throw new Error("production_tools_list_rpc_error");
    return compareToolInventory(source, payload?.result?.tools, TOOLS);
  }
  throw new Error(`production_tools_list_http_${lastStatus || 503}`);
}

async function main() {
  const directory = dirname(fileURLToPath(import.meta.url));
  const source = (await readFile(join(directory, "worker.js"), "utf8")) + "\n" + (await readFile(join(directory, "operational-tools.js"), "utf8"));
  const report = await verifyProductionTools({
    source,
    endpoint: process.env.MCP_WORKER_URL,
    token: process.env.MCP_VERIFY_TOKEN
  });
  const output = { check: "production_tools_list", status: "PASS", ...report };
  console.log(JSON.stringify(output));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `## Production MCP tools/list\n\n- Status: PASS\n- Source-declared tools: ${report.declared_count}\n- Production tools/list: ${report.production_count}\n- Input/output schemas compared field-by-field: ${report.schema_compared_count}\n- Schema mismatches: ${report.schema_mismatch_count}\n\n${report.names.map((name) => `- \`${name}\``).join("\n")}\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}