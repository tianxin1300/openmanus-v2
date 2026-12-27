import { isRetryableStatus, sanitizeUpstreamText } from "./keys.mjs";

function defaultSleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export const MAX_ATTEMPTS_PER_COMPLETE = 8;
export const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
export const FIRST_TOKEN_TIMEOUT_MS = 4000;

// Isolate-level negative cache: a model/key that just failed with a
// deterministic status is skipped for 5 minutes instead of being retried
// first on every turn. Keys record provider + model + key index only —
// never key material.
const negativeCache = new Map();
export function clearProviderNegativeCache() { negativeCache.clear(); }
function negativeHit(id, nowMs) {
  const until = negativeCache.get(id);
  if (!until) return false;
  if (until <= nowMs) { negativeCache.delete(id); return false; }
  return true;
}
function negativePut(id, nowMs) {
  negativeCache.set(id, nowMs + NEGATIVE_CACHE_TTL_MS);
  if (negativeCache.size > 512) {
    for (const [key, until] of negativeCache) if (until <= nowMs) negativeCache.delete(key);
  }
}
const modelCacheId = (provider, model) => "model|" + provider + "|" + model;
const keyCacheId = (provider, kIdx) => "key|" + provider + "|" + kIdx;

// One attempt. Streaming attempts get a first-token deadline: no delta
// within the budget aborts the attempt (before anything was shown, so
// failover cannot duplicate text) and the caller moves to the next
// candidate. Once a token has been emitted, failures are partialStream
// and never fail over.
async function callClientDetailed(client, messages, options, stats) {
  if (typeof options?.onToken === "function" && typeof client.completeStreamDetailed === "function") {
    const startedMs = Date.now();
    const budgetMs = Number.isFinite(options.firstTokenTimeoutMs)
      ? Math.max(0, options.firstTokenTimeoutMs)
      : FIRST_TOKEN_TIMEOUT_MS;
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
    const all = [];
    for (let gIdx = 0; gIdx < this.groups.length; gIdx++) {
      const group = this.groups[gIdx];
      for (let mIdx = 0; mIdx < group.models.length; mIdx++) {
        for (let kIdx = 0; kIdx < group.keys.length; kIdx++) all.push({ gIdx, mIdx, kIdx });
      }
    }
    const last = this.lastAttempt;
    if (!last) return all;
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
      if (!switchAway && (negativeHit(modelCacheId(group.provider, model), nowMs) || negativeHit(keyCacheId(group.provider, kIdx), nowMs))) {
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
        const detail = await callClientDetailed(group.createClient(group.keys[kIdx], model), messages, options, stats);
        const ms = Date.now() - attemptStartedMs;
        if ((typeof detail?.text === "string" && detail.text.trim()) || (Array.isArray(detail?.tool_calls) && detail.tool_calls.length > 0)) {
          this.attempts.push({ provider: group.provider, model, keyIdx: kIdx, ok: true, status: 200, errorCode: null, ms, ttftMs: stats.ttftMs });
          return this.#recordSuccess(group, model, gIdx, mIdx, kIdx, detail);
        }
        statuses.push("empty");
        this.attempts.push({ provider: group.provider, model, keyIdx: kIdx, ok: false, status: 200, errorCode: "empty", ms, ttftMs: stats.ttftMs });
      } catch (error) {
        if (error?.message === "provider_aborted" || error?.partialStream) throw error;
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
        this.attempts.push({ provider: group.provider, model, keyIdx: kIdx, ok: false, status, errorCode: upstreamCode || errorCode, ms, ttftMs: stats.ttftMs, ...(upstreamMessage ? { upstreamMessage } : {}) });
        console.info("provider_attempt_failed", JSON.stringify({ provider: group.provider, model, keyIdx: kIdx, status, errorCode: upstreamCode || errorCode, ms, ttftMs: stats.ttftMs, ...(upstreamMessage ? { upstreamMessage } : {}) }));
        if (status !== null && isRetryableStatus(status)) {
          if (status === 429 && !this.rotateKeysOn429) {
            const summary = [...statusByProvider.entries()].map(([p, s]) => p + "=" + s.join(",")).join(";");
            throw new Error("provider_rate_limited_no_rotate:" + summary);
          }
          const waitMs = Math.min(this.maxRetryWaitMs, Number.isFinite(error.retryAfterMs) ? Math.max(0, error.retryAfterMs) : 0);
          if (waitMs > 0 && idx + 1 < candidates.length && attemptCount < MAX_ATTEMPTS_PER_COMPLETE) await this.sleepFn(waitMs);
          if (status === 429) blockedKeys.add(gIdx + ":" + kIdx);
          continue;
        }
        if (status === 413) {
          // Payload too large for this provider: do not replay the same body
          // against its other keys/models; move to the next provider.
          blockedProviders.add(gIdx);
          negativePut(modelCacheId(group.provider, model), this.nowFn());
        } else if (status === 401 || status === 403) {
          blockedKeys.add(gIdx + ":" + kIdx);
          negativePut(keyCacheId(group.provider, kIdx), this.nowFn());
        } else if ([400, 402, 404, 422].includes(status)) {
          blockedModels.add(gIdx + ":" + mIdx);
          if (status === 400 || status === 404) negativePut(modelCacheId(group.provider, model), this.nowFn());
        }
      }
    }
    // Exactly one real attempt and it failed: no failover happened, so keep
    // the pre-router error code callers already match on
    // (provider_http_<status> etc.) instead of wrapping it in
    // provider_all_unavailable. Multiple exhausted candidates keep the
    // per-provider summary.
    if (attemptCount === 1 && soleFailure) {
      const error = new Error(soleFailure.code);
      if (soleFailure.status !== null) error.status = soleFailure.status;
      throw error;
    }
    const summary = this.groups.map((g) => g.provider + "=" + ((statusByProvider.get(g.provider) || []).join(",") || "skipped")).join(";");
    throw new Error("provider_all_unavailable:" + summary);
  }

  async complete(messages, options = {}) {
    const detail = await this.completeDetailed(messages, options);
    return options?.detailed ? detail : detail.text;
  }
}
