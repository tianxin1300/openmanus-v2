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

export function compareToolInventory(source, productionTools) {
  const declared = declaredToolNames(source);
  if (!Array.isArray(productionTools)) throw new Error("production_tools_list_missing");
  const actual = productionTools.map((tool) => tool?.name);
  if (actual.some((name) => typeof name !== "string") || new Set(actual).size !== actual.length) {
    throw new Error("production_tools_list_invalid_or_duplicate");
  }
  const missing = declared.filter((name) => !actual.includes(name));
  const unexpected = actual.filter((name) => !declared.includes(name));
  if (actual.length !== declared.length || missing.length || unexpected.length) {
    throw new Error(JSON.stringify({
      error: "production_tool_inventory_mismatch",
      declared_count: declared.length,
      production_count: actual.length,
      missing,
      unexpected
    }));
  }
  return { declared_count: declared.length, production_count: actual.length, names: actual };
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
    return compareToolInventory(source, payload?.result?.tools);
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
      `## Production MCP tools/list\n\n- Status: PASS\n- Source-declared tools: ${report.declared_count}\n- Production tools/list: ${report.production_count}\n\n${report.names.map((name) => `- \`${name}\``).join("\n")}\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
