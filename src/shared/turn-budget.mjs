// Per-turn subrequest budget, verification/tool-list caches, and model attempt log.
import { AsyncLocalStorage } from "node:async_hooks";

const als = new AsyncLocalStorage();
const TOOLS_TTL_MS = 10 * 60 * 1000;
const modelNames = new Map();
let toolsCache = null;
let originalFetch = null;

export function clearTurnCaches() { toolsCache = null; }

export function createTurn(env = {}) {
  const external = Number(env.SUBREQUEST_LIMIT_EXTERNAL) || 50;
  const internal = Number(env.SUBREQUEST_LIMIT_INTERNAL) || 1000;
  return { limits: { external, internal }, external: 0, internal: 0, externalByKind: {}, internalByKind: {}, attempts: [], stopped: false, toolListCache: null, lastSuccessfulModel: null };
}

export function nearLimit(turn) {
  return turn.external >= turn.limits.external - 10 || turn.internal >= turn.limits.internal - 100;
}

export function budgetMessage(turn) {
  return "本轮已提前收尾：子请求接近上限（外部 " + turn.external + "/" + turn.limits.external + "，内部 " + turn.internal + "/" + turn.limits.internal + "）。对话已保留，请在同一对话里继续发送。";
}

function consumeExternal(turn, kind) {
  if (!turn) return;
  if (turn.external >= turn.limits.external - 3) {
    turn.stopped = true;
    const error = new Error("subrequest_budget_near_limit");
    error.code = "subrequest_budget_near_limit";
    throw error;
  }
  turn.external += 1;
  turn.externalByKind[kind] = (turn.externalByKind[kind] || 0) + 1;
}

function llmModel(url, init) {
  if (String(init?.method || "").toUpperCase() !== "POST") return null;
  const gemini = /\/models\/([^/:]+):(?:stream)?[gG]enerateContent/.exec(url);
  if (gemini) return decodeURIComponent(gemini[1]);
  if (!/\/(chat\/completions|messages)(\?|$)/.test(url)) return null;
  try { return String(JSON.parse(init.body).model || "") || null; } catch { return null; }
}

async function countedFetch(input, init) {
  const turn = als.getStore();
  if (!turn) return originalFetch.call(globalThis, input, init);
  const url = typeof input === "string" ? input : input?.url || String(input);
  const model = llmModel(url, init);
  consumeExternal(turn, model ? "model_provider" : "fetch");
  if (model) {
    const attemptStartedMs = Date.now();
    const attempt = { model, outcome: "network", status: null, errorCode: null, ms: null, ttftMs: null };
    turn.attempts.push(attempt);
    try {
      const response = await originalFetch.call(globalThis, input, init);
      // Headers back = first-byte proxy at the fetch layer; the router
      // records the true first-token time per attempt.
      attempt.ttftMs = Date.now() - attemptStartedMs;
      attempt.ms = attempt.ttftMs;
      attempt.status = response.status;
      attempt.outcome = response.ok ? "ok" : String(response.status);
      attempt.errorCode = response.ok ? null : String(response.status);
      if (response.ok) turn.lastSuccessfulModel = model;
      if (response.ok && model.startsWith("ep-")) {
        const data = await response.clone().json().catch(() => null);
        if (typeof data?.model === "string" && data.model && !data.model.startsWith("ep-")) modelNames.set(model, data.model);
      }
      return response;
    } catch (error) {
      attempt.ms = Date.now() - attemptStartedMs;
      if (/timeout|abort/i.test(String(error?.name) + String(error?.message))) { attempt.outcome = "timeout"; attempt.errorCode = "timeout"; }
      else attempt.errorCode = "network";
      throw error;
    }
  }
  return originalFetch.call(globalThis, input, init);
}

export function runTurn(turn, fn) {
  if (globalThis.fetch !== countedFetch) {
    originalFetch = globalThis.fetch;
    globalThis.fetch = countedFetch;
  }
  return als.run(turn, fn);
}

function countedNamespace(turn, name, ns) {
  return {
    idFromName: (name) => ns.idFromName(name),
    get: (id) => {
      const stub = ns.get(id);
      return { fetch: (...args) => { turn.internal += 1; turn.internalByKind[name] = (turn.internalByKind[name] || 0) + 1; return stub.fetch(...args); } };
    },
  };
}

// GitHub App access validation is cached in github-app.mjs; this wrapper only counts real fetches.
function countedGithubFetch(base, turn) {
  return async (url, init = {}) => {
    if (typeof base === "function") consumeExternal(turn, "github_app");
    return (base || globalThis.fetch)(url, init);
  };
}

function cachedMcp(turn, binding) {
  return {
    async fetch(request) {
      const rpc = await request.clone().json().catch(() => null);
      const isList = rpc?.method === "tools/list";
      const cached = toolsCache;
      if (isList && cached && cached.expiresAt > Date.now()) {
        turn.toolListCache = { status: "hit", toolCount: cached.result.tools?.length || 0, expiresAt: cached.expiresAt };
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: cached.result });
      }
      if (isList) turn.toolListCache = { status: "miss" };
      turn.internal += 1;
      turn.internalByKind.mcp = (turn.internalByKind.mcp || 0) + 1;
      const response = await binding.fetch(request);
      if (isList && response.ok) {
        const data = await response.clone().json().catch(() => null);
        if (Array.isArray(data?.result?.tools) && data.result.tools.length) {
          const expiresAt = Date.now() + TOOLS_TTL_MS;
          toolsCache = { result: data.result, expiresAt };
          turn.toolListCache = { status: "miss", toolCount: data.result.tools.length, expiresAt };
        }
      }
      return response;
    },
  };
}

export function instrumentEnv(turn, env) {
  const out = { ...env, TURN_METRICS: turn, GITHUB_APP_FETCH: countedGithubFetch(env.GITHUB_APP_FETCH, turn) };
  for (const name of ["TASKS", "CONNECTIONS", "AUDIT"]) if (env[name]) out[name] = countedNamespace(turn, name, env[name]);
  if (env.MY_GITHUB_MCP) out.MY_GITHUB_MCP = cachedMcp(turn, env.MY_GITHUB_MCP);
  return out;
}

const endpointIds = (env) => String(env.VOLCANO_MODEL || "").split(/[\s,;]+/).filter((id) => id.startsWith("ep-"));

export function displayModel(model) {
  if (!String(model || "").startsWith("ep-")) return model;
  return modelNames.get(model) || "火山模型（接口未返回名称）";
}

export function aliasEndpoint(env, id) {
  const index = endpointIds(env).indexOf(id);
  return index < 0 ? id : "volcano-endpoint-" + (index + 1);
}

export function resolveEndpoint(env, alias) {
  const match = /^volcano-endpoint-(\d+)$/.exec(String(alias || ""));
  return match ? endpointIds(env)[Number(match[1]) - 1] || alias : alias;
}

export function scrubEndpoints(text) {
  return String(text).replace(/\bep-\d{8,}[A-Za-z0-9-]*/g, (id) => displayModel(id));
}

export async function scrubResponse(response) {
  const text = scrubEndpoints(await response.text());
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding", "content-md5", "etag"]) headers.delete(name);
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}

export function rotationFor(attempts, preferredModel = "") {
  if (!Array.isArray(attempts) || !attempts.length) return null;
  let lastOkIdx = -1;
  for (let i = attempts.length - 1; i >= 0; i -= 1) if (attempts[i]?.outcome === "ok") { lastOkIdx = i; break; }
  if (lastOkIdx <= 0) return null;
  const first = attempts[0];
  if (first.outcome === "ok") return null;
  const fromLabel = displayModel(first.model);
  const toLabel = displayModel(attempts[lastOkIdx].model);
  if (!fromLabel || !toLabel || fromLabel === toLabel) return null;
  const preferredLabel = preferredModel ? displayModel(preferredModel) : "";
  if (preferredLabel && preferredLabel !== fromLabel) return null;
  const reason = first.outcome === "401" || first.outcome === "403" ? "所选模型鉴权失败"
    : first.outcome === "429" ? "所选模型触发限流"
      : first.outcome === "timeout" ? "所选模型请求超时"
        : first.outcome === "network" ? "所选模型连接失败"
          : /^5\d\d$/.test(String(first.outcome || "")) ? "所选模型上游错误"
            : "已切换至可用模型";
  return { from: fromLabel, to: toLabel, reason };
}
