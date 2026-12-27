import { isRetryableStatus, sanitizeUpstreamText } from "./keys.mjs";

function defaultSleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export const MAX_ATTEMPTS_PER_COMPLETE = 8;
export const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
export const FIRST_TOKEN_TIMEOUT_MS = 4000;

// Raw provider detail rides on error.detail / error.code / attemptCount for
// logs and the collapsible summary only; user-facing copy is produced at
// the chat boundary by humanizeToolError, never from error.message.
function extractProviderCode(error) {
  const msg = String(error?.message || "");
  return /^provider_[a-z0-9_]+/i.test(msg) ? msg.split(":")[0] : "provider_error";
}
function providerError(code, detail, attemptCount, status = null, attempts = []) {
  const error = new Error(detail && detail !== code ? code + ":" + detail : code);
  error.code = code;
  error.detail = detail || code;
  error.attemptCount = attemptCount;
  // Per-attempt classification (provider/model/status/errorCode only,
  // never key material) so the chat boundary can tell the user honestly
  // whether it was rate limits, auth, or timeouts.
  error.attempts = attempts.map((a) => ({ provider: a.provider, model: a.model, ok: a.ok, status: a.status, errorCode: a.errorCode, ms: a.ms }));
  if (status !== null) error.status = status;
  return error;
}

// Isolate-level negative cache: a model/key that just failed with a
// deterministic status is skipped for 5 minutes instead of being retried
// first on every turn. Keys record provider + model + key index only —
// never key material.
const negativeCache = new Map();
export function clearProviderNegativeCache() { negativeCache.clear(); }
// Probe verdicts feed the same cooldown: a model that just failed the
// probe is skipped by rotation instead of being retried every turn.
export function markModelUnhealthy(provider, model, ttlMs = NEGATIVE_CACHE_TTL_MS) {
  negativePut(modelCacheId(provider, model), Date.now(), ttlMs);
}
function negativeHit(id, nowMs) {
  const until = negativeCache.get(id);
  if (!until) return false;
  if (until <= nowMs) { negativeCache.delete(id); return false; }
  return true;
}
function negativePut(id, nowMs, ttlMs = NEGATIVE_CACHE_TTL_MS) {
  negativeCache.set(id, nowMs + ttlMs);
  if (negativeCache.size > 512) {
    for (const [key, until] of negativeCache) if (until <= nowMs) negativeCache.delete(key);
  }
}
const modelCacheId = (provider, model) => "model|" + provider + "|" + model;
// Fingerprint, never key material: index-only ids collide when the key
// pool changes (rotation, different env), poisoning healthy keys.
function keyFingerprint(key) {
  let h = 0x811c9dc5;
  const str = String(key || "");
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16);
}
const keyCacheId = (provider, key) => "key|" + provider + "|" + keyFingerprint(key);
const keyModelCacheId = (provider, model, key) => "keymodel|" + provider + "|" + model + "|" + keyFingerprint(key);
// Slow-first-token providers (response head 200, first delta >4s in
// production logs) get a longer budget; the negative cache below keeps a
// timed-out model from being re-probed first every round.
export const FIRST_TOKEN_BUDGET_MS = Object.freeze({ zhipu: 12000, volcano: 12000, nvidia: 10000 });
// Mandatory-reasoning OpenRouter models spend time thinking before the
// first content token; reasoning deltas are discarded, so they need the
// slow-provider budget instead of the 4s default.
export const FIRST_TOKEN_MODEL_BUDGET_MS = Object.freeze({
  "z-ai/glm-5.3:free": 12000,
  "particle-ai/particle-1:free": 12000,
});

// One attempt. Streaming attempts get a first-token deadline: no delta
// within the budget aborts the attempt (before anything was shown, so
// failover cannot duplicate text) and the caller moves to the next
// candidate. Once a token has been emitted, failures are partialStream
// and never fail over.
async function callClientDetailed(client, messages, options, stats, providerName = "", modelName = "") {
  if (typeof options?.onToken === "function" && typeof client.completeStreamDetailed === "function") {
    const startedMs = Date.now();
    const budgetMs = Number.isFinite(options.firstTokenTimeoutMs)
      ? Math.max(0, options.firstTokenTimeoutMs)
      : (FIRST_TOKEN_MODEL_BUDGET_MS[modelName] || FIRST_TOKEN_BUDGET_MS[providerName] || FIRST_TOKEN_TIMEOUT_MS);
    const controller = new AbortController();
    let emitted = false;
    let abandoned = false;
    let firstTokenTimedOut = false;
    const onExternalAbort = () => controller.abort(options.signal?.reason || new Error("provider_aborted"));
    if (options.signal?.aborted) onExternalAbort();
    else options.signal?.addEventListener?.("abort", onExternalAbort, { once: true });
    let timer = null;
    const deadline = budgetMs > 0
      ? new Promise((_, reject) => {
          timer = setTimeout(() => {
            if (emitted) return;
            firstTokenTimedOut = true;
            abandoned = true;
            controller.abort(new Error("provider_first_token_timeout"));
            const error = new Error("provider_first_token_timeout");
            error.code = "provider_first_token_timeout";
            reject(error);
          }, budgetMs);
          timer.unref?.();
        })
      : null;
    try {
      const attempt = client.completeStreamDetailed(messages, {
        ...options,
        signal: controller.signal,
        onToken: async (delta) => {
          if (abandoned) return;
          if (!emitted) {
            emitted = true;
            stats.ttftMs = Date.now() - startedMs;
            if (timer) clearTimeout(timer);
          }
          await options.onToken(delta);
        },
      });
      // An abandoned attempt may still settle later; swallow its outcome so
      // it cannot surface as an unhandled rejection or emit late tokens.
      attempt.catch(() => {});
      return deadline ? await Promise.race([attempt, deadline]) : await attempt;
    } catch (error) {
      if (firstTokenTimedOut && !emitted) {
        const timeoutError = new Error("provider_first_token_timeout");
        timeoutError.code = "provider_first_token_timeout";
        throw timeoutError;
      }
      if (emitted) error.partialStream = true;
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener?.("abort", onExternalAbort);
    }
  }
  if (typeof client.completeDetailed === "function") {
    return client.completeDetailed(messages, options);
  }
  const text = await client.complete(messages, options);
  if (text && typeof text === "object" && typeof text.text === "string") {
    return text;
  }
  return {
    text: String(text || ""),
    finish_reason: "stop",
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    provider: client.provider || "unknown",
    model: client.model || "unknown",
  };
}

export class ResilientProvider {
  constructor(groups, options = {}) {
    this.groups = groups;
    this.sleepFn = typeof options.sleep === "function" ? options.sleep : defaultSleep;
    this.maxRetryWaitMs = Number.isFinite(options.maxRetryWaitMs)
      ? Math.max(0, options.maxRetryWaitMs)
      : 4000;
    this.rotateKeysOn429 = options.rotateKeysOn429 !== false;
    this.taskMode = options.taskMode === true;
    this.reasoningEffort = options.reasoningEffort || (this.taskMode ? "high" : "low");
    this.priorityCandidates = Array.isArray(options.priorityCandidates) ? options.priorityCandidates : [];
    this.nowFn = typeof options.now === "function" ? options.now : () => Date.now();
    this.lastUsed = null;
    this.lastResult = null;
    this.lastAttempt = null;
    this.history = [];
    this.attempts = [];
    this.provider = groups[0]?.provider || "unknown";
    this.model = groups[0]?.models?.[0] || "unknown";
  }

  #recordSuccess(group, model, gIdx, mIdx, kIdx, detail) {
    this.lastUsed = { provider: group.provider, model };
    this.lastResult = { ...detail, provider: group.provider, model };
    this.lastAttempt = { gIdx, mIdx, kIdx };
    this.provider = group.provider;
    this.model = model;
    this.history.push({ provider: group.provider, model });
    return this.lastResult;
  }

  // Candidate order: normally group/model/key order, but the candidate that
  // last succeeded on this instance goes first (stickiness), so a healthy
  // route is not re-probed from the head of the failover list every round.
  // switchProviderOrKey is an explicit caller demand to really switch
  // (longdoc cross-model continuation, empty-patches retry, heartbeat
  // retry): other providers go first, then other models/keys of the same
  // provider, and the last success is only the final fallback. Putting
  // same-provider models first would keep the retry on the provider the
  // caller is switching away from and silently break those semantics.
  #candidates(switchAway) {
    // Cross-provider round-robin: one candidate per provider per pass, so
    // the 8-attempt budget reaches every configured provider instead of
    // being eaten by the head provider's model x key grid (2026-12-28
    // 01:22: volcano/huggingface were never reached).
    const perGroup = this.groups.map((group, gIdx) => {
      const list = [];
      for (let mIdx = 0; mIdx < group.models.length; mIdx++) {
        for (let kIdx = 0; kIdx < group.keys.length; kIdx++) list.push({ gIdx, mIdx, kIdx });
      }
      return list;
    });
    const all = [];
    for (let pass = 0; perGroup.some((list) => pass < list.length); pass += 1) {
      for (const list of perGroup) if (pass < list.length) all.push(list[pass]);
    }
    const last = this.lastAttempt;
    if (!last) {
      // Task ranking: GLM 5.3 then Particle-1 are attempts 1 and 2, not
      // round-robin pass 2/3 where the 8-attempt budget may never reach
      // them. Health/negative-cache skipping still applies per attempt.
      const priority = [];
      for (const wanted of this.priorityCandidates) {
        const hit = all.find((c) => this.groups[c.gIdx]?.provider === wanted.provider
          && this.groups[c.gIdx]?.models[c.mIdx] === wanted.model
          && !priority.includes(c));
        if (hit) priority.push(hit);
      }
      return priority.length ? [...priority, ...all.filter((c) => !priority.includes(c))] : all;
    }
    const isLast = (c) => c.gIdx === last.gIdx && c.mIdx === last.mIdx && c.kIdx === last.kIdx;
    if (!switchAway) return [...all.filter(isLast), ...all.filter((c) => !isLast(c))];
    const sameGroup = all.filter((c) => c.gIdx === last.gIdx && !isLast(c));
    const otherGroups = all.filter((c) => c.gIdx !== last.gIdx);
    return [...otherGroups, ...sameGroup, ...all.filter(isLast)];
  }

  async completeDetailed(messages, options = {}) {
    const switchAway = Boolean(options?.switchProviderOrKey && this.lastAttempt);
    const candidates = this.#candidates(switchAway);
    const statusByProvider = new Map();
    const blockedProviders = new Set();
    const blockedModels = new Set();
    const blockedKeys = new Set();
    const rateLimitedModelCount = new Map();
    let attemptCount = 0;
    // Legacy single-attempt error code (provider_http_<status> /
    // provider_network_error / provider_timeout), preserved when no
    // failover actually happened; see the throw at the end.
    let soleFailure = null;
    for (let idx = 0; idx < candidates.length; idx++) {
      if (attemptCount >= MAX_ATTEMPTS_PER_COMPLETE) break;
      const { gIdx, mIdx, kIdx } = candidates[idx];
      const group = this.groups[gIdx];
      const model = group.models[mIdx];
      const nowMs = this.nowFn();
      if (blockedProviders.has(gIdx) || blockedModels.has(gIdx + ":" + mIdx) || blockedKeys.has(gIdx + ":" + kIdx)) continue;
      // The negative cache is a heuristic for ordinary rounds. An explicit
      // switchProviderOrKey demand must really switch, so it is not blocked
      // by a stale negative entry for the provider being switched to; a
      // genuinely dead candidate fails again here and failover continues.
      if (!switchAway && (negativeHit(modelCacheId(group.provider, model), nowMs) || negativeHit(keyCacheId(group.provider, group.keys[kIdx]), nowMs) || negativeHit(keyModelCacheId(group.provider, model, group.keys[kIdx]), nowMs))) {
        const statuses = statusByProvider.get(group.provider) || [];
        statuses.push("negative_cache");
        statusByProvider.set(group.provider, statuses);
        continue;
      }
      const statuses = statusByProvider.get(group.provider) || [];
      statusByProvider.set(group.provider, statuses);
      attemptCount += 1;
      const stats = { ttftMs: null };
      const attemptStartedMs = Date.now();
      try {
        const detail = await callClientDetailed(group.createClient(group.keys[kIdx], model), messages, { reasoningEffort: this.reasoningEffort, ...options }, stats, group.provider, model);
        const ms = Date.now() - attemptStartedMs;
        if ((typeof detail?.text === "string" && detail.text.trim()) || (Array.isArray(detail?.tool_calls) && detail.tool_calls.length > 0)) {
          negativeCache.delete(modelCacheId(group.provider, model));
          negativeCache.delete(keyCacheId(group.provider, group.keys[kIdx]));
          negativeCache.delete(keyModelCacheId(group.provider, model, group.keys[kIdx]));
          this.attempts.push({ provider: group.provider, model, keyIdx: kIdx, ok: true, status: 200, errorCode: null, ms, ttftMs: stats.ttftMs });
          console.info("provider_attempt_ok", JSON.stringify({ provider: group.provider, model, keyIdx: kIdx, ms, ttftMs: stats.ttftMs }));
          return this.#recordSuccess(group, model, gIdx, mIdx, kIdx, detail);
        }
        statuses.push("empty");
        negativePut(keyModelCacheId(group.provider, model, group.keys[kIdx]), this.nowFn(), 60 * 1000);
        this.attempts.push({ provider: group.provider, model, keyIdx: kIdx, ok: false, status: 200, errorCode: "empty", ms, ttftMs: stats.ttftMs });
      } catch (error) {
        if (error?.message === "provider_aborted" || error?.partialStream) {
          if (!Number.isSafeInteger(error.attemptCount)) error.attemptCount = attemptCount;
          if (!error.code) error.code = extractProviderCode(error);
          if (!error.detail) error.detail = error.message;
          throw error;
        }
        const ms = Date.now() - attemptStartedMs;
        const status = Number.isInteger(error?.status) ? error.status : null;
        const errorCode = error?.code === "provider_first_token_timeout"
          ? "first_token_timeout"
          : status !== null ? String(status)
            : (error?.message === "provider_timeout" ? "timeout" : "network");
        statuses.push(errorCode);
        // Only fixed, credential-free codes are ever preserved; upstream
        // bodies/messages never ride along on the thrown error.
        const legacyCode = status !== null ? "provider_http_" + status
          : ["provider_network_error", "provider_timeout", "provider_first_token_timeout"].includes(error?.message) ? error.message
            : null;
        soleFailure = attemptCount === 1 && legacyCode ? { code: legacyCode, status } : null;
        const upstreamCode = error?.upstreamCode ? sanitizeUpstreamText(error.upstreamCode).slice(0, 64) : null;
        const upstreamMessage = error?.upstreamMessage ? sanitizeUpstreamText(error.upstreamMessage) : null;
        const extra = {
          ...(upstreamMessage ? { upstreamMessage } : {}),
          ...(Number.isFinite(error?.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {}),
          ...(error?.upstreamMeta ? { upstreamMeta: error.upstreamMeta } : {}),
          ...(error?.rateLimit ? { rateLimit: error.rateLimit } : {}),
        };
        this.attempts.push({ provider: group.provider, model, keyIdx: kIdx, ok: false, status, errorCode: upstreamCode || errorCode, ms, ttftMs: stats.ttftMs, ...extra });
        console.info("provider_attempt_failed", JSON.stringify({ provider: group.provider, model, keyIdx: kIdx, status, errorCode: upstreamCode || errorCode, ms, ttftMs: stats.ttftMs, ...extra }));
        if (status !== null && isRetryableStatus(status)) {
          if (status === 429 && !this.rotateKeysOn429) {
            const summary = [...statusByProvider.entries()].map(([p, s]) => p + "=" + s.join(",")).join(";");
            throw providerError("provider_rate_limited_no_rotate", summary, attemptCount, 429, this.attempts);
          }
          const waitMs = Math.min(this.maxRetryWaitMs, Number.isFinite(error.retryAfterMs) ? Math.max(0, error.retryAfterMs) : 0);
          if (waitMs > 0 && idx + 1 < candidates.length && attemptCount < MAX_ATTEMPTS_PER_COMPLETE) await this.sleepFn(waitMs);
          if (status === 429) {
            // Account/model-level limit: replaying the same model on the
            // next key burns the attempt budget (production: 8 attempts
            // eaten by one :free model). Skip the model this round and
            // negative-cache key+model briefly.
            // Do not block the key itself: a model-level 429 (e.g. a
            // :free upstream pool) must not starve the next ranked model
            // on the same key (GLM 5.3 -> Particle-1).
            // Two 429s on one model is enough evidence; further keys
            // replaying it only burn the attempt budget.
            const seen429 = (rateLimitedModelCount.get(gIdx + ":" + mIdx) || 0) + 1;
            rateLimitedModelCount.set(gIdx + ":" + mIdx, seen429);
            if (seen429 >= 2) blockedModels.add(gIdx + ":" + mIdx);
            negativePut(keyModelCacheId(group.provider, model, group.keys[kIdx]), this.nowFn(), 60 * 1000);
          } else {
            // 408/5xx: short negative cache so a dead provider is not
            // re-probed first on every turn.
            negativePut(keyModelCacheId(group.provider, model, group.keys[kIdx]), this.nowFn(), 60 * 1000);
          }
          continue;
        }
        if (status === 413) {
          // Single request exceeds the provider TPM cap: block this round
          // only. Negative-caching the model would kill later small
          // requests that would have succeeded.
          blockedProviders.add(gIdx);
        } else if (status === 401 || status === 403) {
          blockedKeys.add(gIdx + ":" + kIdx);
          negativePut(keyCacheId(group.provider, group.keys[kIdx]), this.nowFn());
        } else if ([400, 402, 404, 410, 422].includes(status)) {
          // 410 = model EOL upstream, same treatment as 404: never probe
          // it again this isolate window.
          blockedModels.add(gIdx + ":" + mIdx);
          negativePut(modelCacheId(group.provider, model), this.nowFn());
        } else if (errorCode === "first_token_timeout") {
          blockedModels.add(gIdx + ":" + mIdx);
          negativePut(modelCacheId(group.provider, model), this.nowFn(), 2 * 60 * 1000);
        } else {
          // Network/total-timeout/other: short negative cache, same reason.
          negativePut(keyModelCacheId(group.provider, model, group.keys[kIdx]), this.nowFn(), 60 * 1000);
        }
      }
    }
    // Exactly one real attempt and it failed: no failover happened, so keep
    // the pre-router error code callers already match on
    // (provider_http_<status> etc.) instead of wrapping it in
    // provider_all_unavailable. Multiple exhausted candidates keep the
    // per-provider summary.
    if (attemptCount === 1 && soleFailure) {
      throw providerError(soleFailure.code, soleFailure.code, attemptCount, soleFailure.status, this.attempts);
    }
    const summary = this.groups.map((g) => g.provider + "=" + ((statusByProvider.get(g.provider) || []).join(",") || "skipped")).join(";");
    throw providerError("provider_all_unavailable", summary, attemptCount, null, this.attempts);
  }

  async complete(messages, options = {}) {
    const detail = await this.completeDetailed(messages, options);
    return options?.detailed ? detail : detail.text;
  }
}
