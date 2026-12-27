// Wire-format schema slimming: constraint keywords the model does not need
// (pattern/length/range) are stripped recursively and descriptions capped,
// shrinking every tool-mount request. additionalProperties is kept: it is
// schema semantics (closed argument objects), not a range hint, and costs
// almost no tokens. This only shapes what the model sees; argument
// validation still runs server-side in the MCP/tool layer against the
// original schema, and the input spec objects are never mutated.
const STRIPPED_SCHEMA_KEYS = new Set(["pattern", "minLength", "maxLength", "minimum", "maximum"]);
export function slimToolSchema(schema) {
  if (!schema || typeof schema !== "object") return { type: "object", properties: {} };
  if (Array.isArray(schema)) return schema.map((item) => (item && typeof item === "object" ? slimToolSchema(item) : item));
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (STRIPPED_SCHEMA_KEYS.has(key)) continue;
    if (key === "description") out.description = String(value || "").slice(0, 160);
    else if (value && typeof value === "object") out[key] = slimToolSchema(value);
    else out[key] = value;
  }
  return out;
}

export function toOpenAIToolDefs(specs = []) {
  return (Array.isArray(specs) ? specs : []).map((spec) => ({
    type: "function",
    function: {
      name: spec.name,
      description: String(spec.description || "").slice(0, 160),
      parameters: slimToolSchema(spec.inputSchema || spec.parameters),
    },
  }));
}

function toGeminiSchema(schema) {
  if (!schema || typeof schema !== "object") return { type: "OBJECT", properties: {} };
  const out = {};
  if (schema.type) out.type = String(schema.type).toUpperCase();
  if (schema.description) out.description = String(schema.description).slice(0, 160);
  if (Array.isArray(schema.enum)) out.enum = [...schema.enum];
  if (Array.isArray(schema.required)) out.required = [...schema.required];
  for (const key of ["minItems", "maxItems"]) {
    if (Number.isFinite(schema[key])) out[key] = schema[key];
  }
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (schema.properties && typeof schema.properties === "object") {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = toGeminiSchema(v);
    }
  }
  return out;
}

export function toGeminiToolDefs(specs = []) {
  const decls = (Array.isArray(specs) ? specs : []).map((spec) => ({
    name: spec.name,
    description: String(spec.description || "").slice(0, 160),
    parameters: toGeminiSchema(spec.inputSchema || spec.parameters),
  }));
  return decls.length ? [{ functionDeclarations: decls }] : [];
}

export function toAnthropicToolDefs(specs = []) {
  return (Array.isArray(specs) ? specs : []).map((spec) => ({
    name: spec.name,
    description: String(spec.description || "").slice(0, 160),
    input_schema: slimToolSchema(spec.inputSchema || spec.parameters),
  }));
}

export function safeParseToolArgs(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function normalizeOpenAIToolCalls(choice) {
  const raw = choice?.message?.tool_calls;
  if (!Array.isArray(raw) || !raw.length) return [];
  return raw.map((item, idx) => ({
    id: String(item?.id || ("call_" + idx)),
    name: String(item?.function?.name || item?.name || "").trim(),
    arguments: safeParseToolArgs(item?.function?.arguments ?? item?.arguments),
  })).filter((item) => item.name);
}

export function formatOpenAIMessages(messages = []) {
  return messages.map((msg) => {
    if (msg.role === "tool") {
      return {
        role: "tool",
        tool_call_id: String(msg.tool_call_id || msg.toolCallId || "call_0"),
        content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? null),
      };
    }
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      return {
        role: "assistant",
        content: msg.content || null,
        tool_calls: msg.tool_calls.map((c, idx) => ({
          id: String(c.id || ("call_" + idx)),
          type: "function",
          function: {
            name: c.name || c.function?.name || "",
            arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? c.function?.arguments ?? {}),
          },
        })),
      };
    }
    return { role: msg.role, content: String(msg.content ?? "") };
  });
}

export function normalizeGeminiToolCalls(candidate) {
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return [];
  return parts
    .filter((p) => p?.functionCall?.name)
    .map((p, idx) => ({
      id: String(p.functionCall.id || ("gemini_call_" + idx)),
      name: String(p.functionCall.name).trim(),
      arguments: safeParseToolArgs(p.functionCall.args),
      // Gemini 3.x requires the thought signature echoed back with the
      // functionCall history or the next round 400s.
      ...(p.thoughtSignature ? { thought_signature: String(p.thoughtSignature) } : {}),
    }));
}

export function normalizeAnthropicToolCalls(result) {
  const blocks = result?.content;
  if (!Array.isArray(blocks)) return [];
  return blocks
    .filter((b) => b?.type === "tool_use" && b.name)
    .map((b, idx) => ({
      id: String(b.id || ("anthropic_call_" + idx)),
      name: String(b.name).trim(),
      arguments: safeParseToolArgs(b.input),
    }));
}

// Internal toolChoice contract shared by every provider route:
//   { name: "workspace_exec" }  force exactly that tool
//   "required" | "auto" | "none"
// Each provider translates it to its own wire format; callers never build
// provider-specific shapes.
export function forcedToolName(toolChoice) {
  return toolChoice && typeof toolChoice === "object" && typeof toolChoice.name === "string" && toolChoice.name
    ? toolChoice.name
    : null;
}

export function toOpenAIToolChoice(toolChoice) {
  const name = forcedToolName(toolChoice);
  if (name) return { type: "function", function: { name } };
  return ["required", "none"].includes(toolChoice) ? toolChoice : "auto";
}

export function toGeminiToolConfig(toolChoice) {
  const name = forcedToolName(toolChoice);
  if (name) return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [name] } };
  if (toolChoice === "required") return { functionCallingConfig: { mode: "ANY" } };
  if (toolChoice === "none") return { functionCallingConfig: { mode: "NONE" } };
  return { functionCallingConfig: { mode: "AUTO" } };
}

export function toAnthropicToolChoice(toolChoice) {
  const name = forcedToolName(toolChoice);
  if (name) return { type: "tool", name };
  if (toolChoice === "required") return { type: "any" };
  if (toolChoice === "none") return { type: "none" };
  return { type: "auto" };
}
