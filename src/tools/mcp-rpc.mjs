function fail(message) { throw new Error(message); }

async function rpcMcp(env, method, params = {}, extraHeaders = {}) {
  if (!env?.MY_GITHUB_MCP || typeof env.MY_GITHUB_MCP.fetch !== "function") fail("github_mcp_service_binding_missing");
  if (typeof env.MCP_DISPATCH_TOKEN !== "string" || !env.MCP_DISPATCH_TOKEN) fail("github_mcp_service_token_missing");
  const id = crypto.randomUUID();
  let response;
  try {
    response = await env.MY_GITHUB_MCP.fetch(new Request("https://my-github-mcp.internal/mcp", {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: "Bearer " + env.MCP_DISPATCH_TOKEN,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }));
  } catch (error) {
    const detail = String(error?.message || error || "");
    if (/worker_subrequest_limit_exceeded|too many subrequests|subrequest limit exceeded/i.test(detail)) {
      const classified = new Error("worker_subrequest_limit_exceeded");
      classified.code = "worker_subrequest_limit_exceeded";
      throw classified;
    }
    throw error;
  }
  if (response.status >= 300 && response.status < 400) fail("github_mcp_redirect_rejected_http_" + response.status);
  if (!response.ok) fail("github_mcp_http_" + response.status);
  let payload;
  try { payload = await response.json(); } catch { fail("github_mcp_invalid_json"); }
  if (payload?.jsonrpc !== "2.0" || payload.id !== id) fail("github_mcp_rpc_response_mismatch");
  if (payload.error) fail("github_mcp_tool_error:" + String(payload.error.message || "unknown").slice(0, 240));
  return payload.result;
}

export async function listMcpToolSpecs(env) {
  const result = await rpcMcp(env, "tools/list", {});
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  return tools.map((t) => ({
    name: String(t?.name || "").trim(),
    description: String(t?.description || "").slice(0, 320),
    inputSchema: t?.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object", properties: {} },
  })).filter((t) => t.name);
}

export async function listMcpTools(env) {
  return (await listMcpToolSpecs(env)).map(({ name, description }) => ({
    name,
    description: description.slice(0, 220),
  }));
}

export async function callMcp(env, name, args, extraHeaders = {}) {
  const result = await rpcMcp(env, "tools/call", { name, arguments: args }, extraHeaders);
  if (!result || result.isError) fail("github_mcp_tool_failed:" + String(result?.content?.[0]?.text || "empty_result").slice(0, 240));
  return result;
}
