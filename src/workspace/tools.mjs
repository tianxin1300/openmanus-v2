export const WORKSPACE_TOOL_NAMES = Object.freeze([
  "workspace_exec",
  "workspace_snapshot",
  "workspace_rollback",
  "workspace_read_range",
  "workspace_edit",
  "workspace_delete",
]);

export const WORKSPACE_TOOL_SPECS = Object.freeze([
  {
    name: "workspace_exec",
    description: "Execute allowlisted batched commands on the task branch inside a GitHub Actions Runner and return stdout/stderr logs.",
    parameters: {
      type: "object",
      properties: {
        commands: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
          description: "Allowlisted commands to run sequentially on the task branch.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 1000,
          maximum: 300000,
          description: "Batch timeout in milliseconds.",
        },
        patch_blob_sha: {
          type: "string",
          pattern: "^[0-9a-f]{40}$",
          description: "Optional Git blob SHA-1 for a verified patch stored in the repository object database.",
        },
      },
      required: ["commands"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_snapshot",
    description: "Create an immutable snapshot pointing at the current task branch commit SHA before or after edits.",
    parameters: {
      type: "object",
      properties: {
        label: {
          type: "string",
          maxLength: 120,
          description: "Optional human-readable snapshot label.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_rollback",
    description: "Restore the task branch to a previously recorded snapshot_id and verify SHA/content hash equality.",
    parameters: {
      type: "object",
      properties: {
        snapshot_id: {
          type: "string",
          minLength: 4,
          maxLength: 120,
          description: "Snapshot ID returned by workspace_snapshot or pre-edit auto-snapshot.",
        },
      },
      required: ["snapshot_id"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_read_range",
    description: "Read a bounded line range of a repository file on the task branch for large-file inspection.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, maxLength: 500 },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["path", "start_line", "end_line"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_edit",
    description: "Create a file or apply an exact unique search/replace edit on the task branch with automatic pre-edit snapshot.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, maxLength: 500 },
        action: { type: "string", enum: ["create", "patch"] },
        content: { type: "string", description: "Full content for create action." },
        search: { type: "string", description: "Exact unique substring for patch action." },
        replace: { type: "string", description: "Replacement substring for patch action." },
        message: { type: "string", maxLength: 200 },
      },
      required: ["path", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_delete",
    description: "Delete a file on the task branch with automatic pre-edit snapshot and audit record.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, maxLength: 500 },
        message: { type: "string", maxLength: 200 },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
]);

export function toOpenAITools(specs = WORKSPACE_TOOL_SPECS) {
  return specs.map((spec) => ({
    type: "function",
    function: {
      name: spec.name,
      description: spec.description,
      parameters: structuredClone(spec.parameters),
    },
  }));
}

function toGeminiSchema(schema) {
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  if (schema.type) out.type = String(schema.type).toUpperCase();
  if (schema.description) out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = [...schema.enum];
  if (Array.isArray(schema.required)) out.required = [...schema.required];
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (schema.properties && typeof schema.properties === "object") {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = toGeminiSchema(v);
    }
  }
  return out;
}

export function toGeminiFunctionDeclarations(specs = WORKSPACE_TOOL_SPECS) {
  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: toGeminiSchema(spec.parameters),
  }));
}

export function normalizeProviderName(provider) {
  const raw = String(provider || "").trim().toLowerCase();
  if (!raw) return "unknown";
  if (raw.includes("gemini") || raw === "google") return "gemini";
  if (raw.includes("gpt") || raw === "openai") return "openai";
  return raw;
}

export function getWorkspaceToolsForProvider(provider) {
  const norm = normalizeProviderName(provider);
  if (norm === "gemini") {
    return [{ functionDeclarations: toGeminiFunctionDeclarations() }];
  }
  return toOpenAITools();
}