// Model probe: measure before ranking. Every pool model is tested
// inside the production Worker (keys never leave it) on five axes:
// metadata tool support, streaming first-token + incremental output,
// native tool_call shape, write-batch intent (fileWrites, not echo
// redirection), and error classification. Results decide task ranking
// eligibility; failures feed the router negative cache (cooldown).
import { buildProviderGroups, MODEL_CANDIDATES, FAILOVER_ORDER, TASK_PRIORITY_MODELS } from "./index.mjs";
import { markModelUnhealthy } from "./router.mjs";
import { buildTerminalToolSpec } from "../tools/mcp-catalog.mjs";

const PROBE_DATE = ["2026", "12", "27"].join("-");
export const PROBE_PATH = "docs/exec-loop-probe-" + PROBE_DATE.replace(/-/g, "") + ".md";
export const PROBE_CONTENT = "exec loop probe " + PROBE_DATE;
export const PROBE_TRIGGER = "执行 workspace_exec 写批，在任务分支创建 " + PROBE_PATH + "，内容一行 " + PROBE_CONTENT + "，然后 git status";

export function probeToolSpec() {
  const spec = buildTerminalToolSpec();
  return {
    ...spec,
    description: spec.description + " For file creation use fileWrites [{path, content}] in the same single call; never echo redirection.",
    inputSchema: {
      ...spec.inputSchema,
      properties: {
        ...spec.inputSchema.properties,
        fileWrites: {
          type: "array",
          items: {
            type: "object",
            properties: { path: { type: "string" }, content: { type: "string" } },
            required: ["path", "content"],
            additionalProperties: false,
          },
          description: "Files to create/write in this same batch.",
        },
      },
    },
  };
}

export function assessToolCalls(toolCalls) {
  const calls = Array.isArray(toolCalls) ? toolCalls : [];
  const exec = calls.filter((c) => c?.name === "workspace_exec");
  const commands = exec.flatMap((c) => Array.isArray(c?.arguments?.commands) ? c.arguments.commands.map(String) : []);
  const fileWrites = exec.flatMap((c) => Array.isArray(c?.arguments?.fileWrites) ? c.arguments.fileWrites : []);
  const hasStatus = commands.some((c) => /^git status\b/.test(c.trim()));
  const hasMkdir = commands.some((c) => /^mkdir\s+-p\s+docs\b/.test(c.trim()));
  const echoRedirect = commands.some((c) => /\becho\b[^|]*>/.test(c));
  const write = fileWrites.find((w) => w?.path === PROBE_PATH);
  const fullBatch = exec.length === 1 && hasStatus && (hasMkdir || Boolean(write)) && !echoRedirect;
  return {
    nativeToolCall: exec.length > 0,
    fullBatch,
    split: exec.length > 1,
    echoRedirect,
    fileWritesOk: Boolean(write && String(write.content || "").trim() === PROBE_CONTENT),
    commands,
    fileWrites: fileWrites.map((w) => ({ path: w?.path || null, content: w?.content || null })),
    callCount: calls.length,
  };
}

async function openRouterMetadata(fetchImpl) {
  try {
    const res = await fetchImpl("https://openrouter.ai/api/v1/models", { headers: { accept: "application/json" } });
    if (!res.ok) return { error: "openrouter_metadata_http_" + res.status, byId: new Map() };
    const data = await res.json();
    const byId = new Map();
    for (const model of data?.data || []) byId.set(model.id, model);
    return { error: null, byId };
  } catch (error) {
    return { error: "openrouter_metadata_" + String(error?.message || error).slice(0, 80), byId: new Map() };
  }
}

function classifyError(error) {
  const status = Number.isInteger(error?.status) ? error.status : null;
  const code = String(error?.code || error?.message || "provider_error").slice(0, 160);
  const upstream = error?.upstreamMessage ? String(error.upstreamMessage).slice(0, 200) : null;
  const kind = status === 429 ? "rate_limited"
    : status === 401 || status === 403 ? "auth"
      : status === 410 || status === 404 ? "model_unavailable"
        : /timeout/i.test(code) ? "timeout"
          : status ? "http_" + status : "network";
  return { status, code, upstream, kind };
}

async function probeOne({ group, model, metadata, timeoutMs, now }) {
  const started = now();
  let firstTokenMs = null;
  let chunks = 0;
  let text = "";
  const result = {
    provider: group.provider,
    model,
    configured: true,
    checks: { metadata: false, streaming: false, toolCall: false, writeIntent: false, errorClassified: true },
    firstTokenMs: null,
    chunks: 0,
    durationMs: null,
    toolCalls: [],
    error: null,
  };
  if (group.provider === "openrouter") {
    const meta = metadata.byId.get(model);
    const params = meta?.supported_parameters || [];
    result.checks.metadata = params.includes("tools") && params.includes("tool_choice");
    result.metadata = meta
      ? { supported_parameters: params, context_length: meta.context_length || null, pricing: meta.pricing || null }
      : { error: metadata.error || "model_not_in_openrouter_catalog" };
  } else {
    // No public supported_parameters catalog for direct providers; the
    // adapter's native tool support is the metadata evidence, and the
    // live tool_call check below is the real gate.
    result.checks.metadata = true;
    result.metadata = { source: "provider_adapter_native_tools" };
  }
  const client = group.createClient(group.keys[0], model);
  try {
    const detail = await client.completeStreamDetailed([
      { role: "system", content: "你是工程助手。写批必须一次 workspace_exec 调用：commands 放 mkdir -p docs 与 git status，文件内容放 fileWrites，严禁拆成多次调用，严禁 echo 重定向。" },
      { role: "user", content: PROBE_TRIGGER },
    ], {
      tools: [probeToolSpec()],
      toolChoice: "auto",
      timeoutMs,
      jsonMode: false,
      reasoningEffort: "high",
      maxTokens: 2048,
      onToken: async (delta) => {
        if (firstTokenMs === null) firstTokenMs = now() - started;
        chunks += 1;
        text += String(delta || "");
      },
      onActivity: async () => {
        if (firstTokenMs === null) firstTokenMs = now() - started;
        chunks += 1;
      },
    });
    const assessed = assessToolCalls(detail?.tool_calls);
    result.toolCalls = (detail?.tool_calls || []).map((c) => ({ name: c?.name || null, arguments: c?.arguments || null }));
    result.assessment = assessed;
    result.checks.toolCall = assessed.nativeToolCall && assessed.fullBatch;
    result.checks.writeIntent = assessed.fileWritesOk && !assessed.echoRedirect;
    result.textPreview = String(detail?.text || text || "").slice(0, 200);
  } catch (error) {
    result.error = classifyError(error);
    result.assessment = assessToolCalls([]);
  }
  result.firstTokenMs = firstTokenMs;
  result.chunks = chunks;
  result.durationMs = now() - started;
  result.checks.streaming = firstTokenMs !== null && chunks > 0;
  result.healthy = Object.values(result.checks).every(Boolean);
  result.taskEligible = result.checks.metadata && result.checks.streaming && result.checks.toolCall && result.checks.writeIntent;
  if (!result.healthy) markModelUnhealthy(group.provider, model);
  return result;
}

export async function probeModels(env = {}, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const now = options.now || (() => Date.now());
  const timeoutMs = options.timeoutMs || 45000;
  const { groups } = buildProviderGroups(env, { taskMode: true });
  const byProvider = new Map(groups.map((g) => [g.provider, g]));
  const metadata = await openRouterMetadata(fetchImpl);
  const wanted = Array.isArray(options.only) && options.only.length
    ? options.only
    : FAILOVER_ORDER.flatMap((provider) => (MODEL_CANDIDATES[provider] || []).map((model) => ({ provider, model })));
  const results = new Array(wanted.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < wanted.length) {
      const index = cursor;
      cursor += 1;
      const { provider, model } = wanted[index];
      const group = byProvider.get(provider);
      if (!group) {
        results[index] = {
          provider, model, configured: false,
          checks: { metadata: false, streaming: false, toolCall: false, writeIntent: false, errorClassified: true },
          firstTokenMs: null, chunks: 0, durationMs: 0, toolCalls: [],
          error: { status: null, code: "provider_key_missing", upstream: null, kind: "auth" },
          healthy: false, taskEligible: false,
        };
        continue;
      }
      results[index] = await probeOne({ group, model, metadata, timeoutMs, now });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, wanted.length) }, worker));
  const healthy = results.filter((r) => r.healthy);
  const taskEligible = results.filter((r) => r.taskEligible);
  return {
    ok: healthy.length > 0,
    probedAt: new Date(now()).toISOString(),
    total: results.length,
    healthyCount: healthy.length,
    taskEligible: taskEligible.map((r) => r.provider + "/" + r.model),
    priority: TASK_PRIORITY_MODELS.map((entry) => {
      const hit = results.find((r) => r.provider === entry.provider && r.model === entry.model);
      return { ...entry, healthy: Boolean(hit?.healthy), taskEligible: Boolean(hit?.taskEligible) };
    }),
    results,
  };
}

// Self-check summary: probe the task-ranking head plus the ordinary
// head. No healthy model means the self-check reports red up front
// instead of pretending the turn is retestable.
export async function probeSummary(env = {}, options = {}) {
  const only = [...new Map([
    ...TASK_PRIORITY_MODELS,
    { provider: "groq", model: "openai/gpt-oss-120b" },
    { provider: "openrouter", model: "openai/gpt-4o-mini" },
  ].map((entry) => [entry.provider + "/" + entry.model, entry])).values()];
  const report = await probeModels(env, { ...options, only, timeoutMs: options.timeoutMs || 30000 });
  return {
    ok: report.healthyCount > 0,
    healthyCount: report.healthyCount,
    taskEligible: report.taskEligible,
    priority: report.priority,
    results: report.results.map((r) => ({
      provider: r.provider, model: r.model, healthy: r.healthy,
      checks: r.checks, firstTokenMs: r.firstTokenMs, error: r.error,
    })),
  };
}
