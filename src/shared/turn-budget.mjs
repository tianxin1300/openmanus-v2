// Per-turn subrequest budget, verification/tool-list caches, and model attempt log.
import { AsyncLocalStorage } from "node:async_hooks";

const als = new AsyncLocalStorage();
const VERIFY_TTL_MS = 5 * 60 * 1000;
const TOOLS_TTL_MS = 10 * 60 * 1000;
const verifyCache = new Map();
const modelNames = new Map();
let toolsCache = null;
let originalFetch = null;

export function clearVerificationCache() { verifyCache.clear(); toolsCache = null; }

export function createTurn(env = {}) {
  const external = Number(env.SUBREQUEST_LIMIT_EXTERNAL) || 50;
  const internal = Number(env.SUBREQUEST_LIMIT_INTERNAL) || 1000;
  return { limits: { external, internal }, external: 0, internal: 0, attempts: [], stopped: false };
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
  turn.lastExternalKind = kind;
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
    const attempt = { model, outcome: "network" };
    turn.attempts.push(attempt);
    try {
      const response = await originalFetch.call(globalThis, input, init);
      attempt.outcome = response.ok ? "ok" : String(response.status);
      if (response.ok && model.startsWith("ep-")) {
        const data = await response.clone().json().catch(() => null);
        if (typeof data?.model === "string" && data.model && !data.model.startsWith("ep-")) modelNames.set(model, data.model);
      }
      return response;
    } catch (error) {
      if (/timeout|abort/i.test(String(error?.name) + String(error?.message))) attempt.outcome = "timeout";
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

function countedNamespace(turn, ns) {
  return {
    idFromName: (name) => ns.idFromName(name),
    get: (id) => {
      const stub = ns.get(id);
      return { fetch: (...args) => { turn.internal += 1; return stub.fetch(...args); } };
    },
  };
}

// Cache only successful installation identity/repository GET responses for five minutes.
function cachedGithubFetch(base, turn) {
  return async (url, init = {}) => {
    const path = new URL(url).pathname;
    const isInstallation = /^\/app\/installations\/\d+$/.test(path);
    const isRepoList = path === "/installation/repositories";
    const cacheable = (init.method || "GET") === "GET" && (isInstallation || isRepoList);
    const key = cacheable ? url + (isRepoList ? " " + init.headers?.Authorization : "") : "";
    const hit = key ? verifyCache.get(key) : null;
    if (hit && hit.expiresAt > Date.now()) return new Response(hit.body, { status: 200 });
    if (key) verifyCache.delete(key);
    if (typeof base === "function") consumeExternal(turn, "github_app");
    const response = await (base || globalThis.fetch)(url, init);
    if (!key || !response.ok) return response;
    const body = await response.text();
    verifyCache.set(key, { body, expiresAt: Date.now() + VERIFY_TTL_MS });
    return new Response(body, { status: 200 });
  };
}

function cachedMcp(turn, binding) {
  return {
    async fetch(request) {
      const rpc = await request.clone().json().catch(() => null);
      const isList = rpc?.method === "tools/list";
      if (isList && toolsCache && toolsCache.expiresAt > Date.now()) {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: toolsCache.result });
      }
      turn.internal += 1;
      const response = await binding.fetch(request);
      if (isList && response.ok) {
        const data = await response.clone().json().catch(() => null);
        if (Array.isArray(data?.result?.tools) && data.result.tools.length) toolsCache = { result: data.result, expiresAt: Date.now() + TOOLS_TTL_MS };
      }
      return response;
    },
  };
}

export function instrumentEnv(turn, env) {
  const out = { ...env, GITHUB_APP_FETCH: cachedGithubFetch(env.GITHUB_APP_FETCH, turn) };
  for (const name of ["TASKS", "CONNECTIONS", "AUDIT"]) if (env[name]) out[name] = countedNamespace(turn, env[name]);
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

const REASONS = { 429: "限流(429)", 401: "密钥无效(401)", 402: "额度不足(402)", 403: "无权限(403)", 404: "模型不可用(404)", timeout: "超时", network: "网络错误", ok: "返回空内容" };
const reasonText = (outcome) => REASONS[outcome] || "接口错误(" + outcome + ")";

export function rotationFor(attempts, preferredModel = "") {
  const last = attempts.at(-1);
  if (!last || last.outcome !== "ok") return null;
  const first = attempts[0];
  if (first.model !== last.model) return { from: displayModel(first.model), to: displayModel(last.model), reason: reasonText(first.outcome) };
  if (preferredModel && preferredModel !== last.model) return { from: displayModel(preferredModel), to: displayModel(last.model), reason: "所选模型未配置可用密钥" };
  return null;
}
