import test from "node:test";
import assert from "node:assert/strict";
import mcpWorker, { TOOLS } from "../../integrations/my-github-mcp/worker.js";

const token = "schema-test-token";
const env = {
  MCP_DISPATCH_TOKEN: token,
  GATEWAY_GITHUB_TOKEN: "fixture-github-token",
  MCP_ALLOWED_REPOSITORIES: JSON.stringify(["tianxin1300/*"])
};

test("tools/list schema surface is present on every declared MCP tool", async () => {
  const request = new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
  });
  const response = await mcpWorker.fetch(request, env);
  assert.equal(response.status, 200);
  const tools = (await response.json()).result.tools;
  assert.equal(tools.length, 79);
  for (const tool of tools) {
    assert.equal(typeof tool.name, "string");
    assert.equal(typeof tool.inputSchema, "object", tool.name + " inputSchema missing");
    assert.equal(tool.inputSchema.type, "object", tool.name + " inputSchema must be an object");
    assert.ok(tool.inputSchema.required === undefined || Array.isArray(tool.inputSchema.required), tool.name + " required must be an array when present");
  }
  assert.equal(TOOLS.length, 79);
});
