import { isRetryableStatus } from "./keys.mjs";

function defaultSleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function callClientDetailed(client, messages, options) {
  if (typeof options?.onToken === "function" && typeof client.completeStreamDetailed === "function") {
    let emitted = false;
    try {
      return await client.completeStreamDetailed(messages, {
        ...options,
        onToken: async (delta) => { emitted = true; await options.onToken(delta); },
      });
    } catch (error) {
      if (emitted) error.partialStream = true;
      throw error;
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
    this.lastUsed = null;
    this.lastResult = null;
    this.lastAttempt = null;
    this.history = [];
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

  #switchedCandidates(last) {
    const out = [];
    const seen = new Set();
    const push = (gIdx, mIdx, kIdx) => {
      const id = gIdx + ":" + mIdx + ":" + kIdx;
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ gIdx, mIdx, kIdx });
      }
    };
    const sameGroup = this.groups[last.gIdx];
    if (sameGroup) {
      for (let kIdx = 0; kIdx < sameGroup.keys.length; kIdx++) {
        if (kIdx !== last.kIdx) push(last.gIdx, last.mIdx, kIdx);
      }
      for (let mIdx = 0; mIdx < sameGroup.models.length; mIdx++) {
        for (let kIdx = 0; kIdx < sameGroup.keys.length; kIdx++) {
          if (kIdx !== last.kIdx) push(last.gIdx, mIdx, kIdx);
        }
      }
    }
    for (let gIdx = 0; gIdx < this.groups.length; gIdx++) {
      if (gIdx === last.gIdx) continue;
      const g = this.groups[gIdx];
      for (let mIdx = 0; mIdx < g.models.length; mIdx++) {
        for (let kIdx = 0; kIdx < g.keys.length; kIdx++) push(gIdx, mIdx, kIdx);
      }
    }
    if (sameGroup) {
      for (let mIdx = 0; mIdx < sameGroup.models.length; mIdx++) {
        if (mIdx !== last.mIdx) push(last.gIdx, mIdx, last.kIdx);
      }
      push(last.gIdx, last.mIdx, last.kIdx);
    }
    return out;
  }

  async #completeSwitched(messages, last, options = {}) {
    const candidates = this.#switchedCandidates(last);
    const statusByProvider = new Map();
    const blockedProviders = new Set();
    const blockedModels = new Set();
    const blockedKeys = new Set();
    for (let idx = 0; idx < candidates.length; idx++) {
      const { gIdx, mIdx, kIdx } = candidates[idx];
      if (blockedProviders.has(gIdx) || blockedModels.has(gIdx + ":" + mIdx) || blockedKeys.has(gIdx + ":" + kIdx)) continue;
      const group = this.groups[gIdx];
      const model = group.models[mIdx];
      const key = group.keys[kIdx];
      const statuses = statusByProvider.get(group.provider) || [];
      statusByProvider.set(group.provider, statuses);
      try {
        const detail = await callClientDetailed(group.createClient(key, model), messages, options);
        if ((typeof detail?.text === "string" && detail.text.trim()) || (Array.isArray(detail?.tool_calls) && detail.tool_calls.length > 0)) {
          return this.#recordSuccess(group, model, gIdx, mIdx, kIdx, detail);
        }
        statuses.push("empty");
      } catch (error) {
        if (error?.message === "provider_aborted" || error?.partialStream) throw error;
        const status = Number.isInteger(error?.status) ? error.status : null;
        const code = status !== null ? String(status) : (error?.message === "provider_timeout" ? "timeout" : "network");
        statuses.push(code);
        if (status !== null && isRetryableStatus(status)) {
          if (status === 429 && !this.rotateKeysOn429) {
            const summary = [...statusByProvider.entries()].map(([p, s]) => p + "=" + s.join(",")).join(";");
            throw new Error("provider_rate_limited_no_rotate:" + summary);
          }
          const waitMs = Math.min(this.maxRetryWaitMs, Number.isFinite(error.retryAfterMs) ? Math.max(0, error.retryAfterMs) : 0);
          if (waitMs > 0 && idx + 1 < candidates.length) await this.sleepFn(waitMs);
          if (status === 429) blockedKeys.add(gIdx + ":" + kIdx);
          continue;
        }
        if (status === 401 || status === 403) blockedKeys.add(gIdx + ":" + kIdx);
        else if ([400, 402, 404, 422].includes(status)) blockedModels.add(gIdx + ":" + mIdx);
      }
    }
    const summary = this.groups.map((g) => g.provider + "=" + ((statusByProvider.get(g.provider) || []).join(",") || "skipped")).join(";");
    throw new Error("provider_all_unavailable:" + summary);
  }

  async completeDetailed(messages, options = {}) {
    if (options?.switchProviderOrKey && this.lastAttempt) {
      return this.#completeSwitched(messages, this.lastAttempt, options);
    }
    const providerStatuses = [];
    for (let gIdx = 0; gIdx < this.groups.length; gIdx++) {
      const group = this.groups[gIdx];
      const statuses = [];
      let stopProvider = false;
      for (let mIdx = 0; mIdx < group.models.length && !stopProvider; mIdx++) {
        const model = group.models[mIdx];
        for (let kIdx = 0; kIdx < group.keys.length; kIdx++) {
          const key = group.keys[kIdx];
          const client = group.createClient(key, model);
          try {
            const detail = await callClientDetailed(client, messages, options);
            if ((typeof detail?.text === "string" && detail.text.trim()) || (Array.isArray(detail?.tool_calls) && detail.tool_calls.length > 0)) {
              return this.#recordSuccess(group, model, gIdx, mIdx, kIdx, detail);
            }
            statuses.push("empty");
          } catch (error) {
            if (error?.message === "provider_aborted" || error?.partialStream) throw error;
            const status = Number.isInteger(error?.status) ? error.status : null;
            const code = status !== null ? String(status) : (error?.message === "provider_timeout" ? "timeout" : "network");
            statuses.push(code);
            const hasMoreKeysInModel = kIdx + 1 < group.keys.length;
            const hasMoreModels = mIdx + 1 < group.models.length;
            const hasMoreProviders = gIdx + 1 < this.groups.length;
            if (status !== null && isRetryableStatus(status)) {
              if (status === 429 && !this.rotateKeysOn429) {
                providerStatuses.push(group.provider + "=" + statuses.join(","));
                throw new Error("provider_rate_limited_no_rotate:" + providerStatuses.join(";"));
              }
              const waitMs = Math.min(
                this.maxRetryWaitMs,
                Number.isFinite(error.retryAfterMs) ? Math.max(0, error.retryAfterMs) : 0
              );
              if (waitMs > 0 && (hasMoreKeysInModel || hasMoreModels || hasMoreProviders)) {
                await this.sleepFn(waitMs);
              }
              if (hasMoreKeysInModel) continue;
              if (status === 429) {
                stopProvider = true;
                break;
              }
              continue;
            }
            if (status === null) continue;
            if (status === 401 || status === 403) {
              if (!hasMoreKeysInModel) stopProvider = true;
              continue;
            }
            if ([400, 402, 404, 422].includes(status)) {
              break;
            }
          }
        }
      }
      providerStatuses.push(group.provider + "=" + (statuses.join(",") || "skipped"));
    }
    throw new Error("provider_all_unavailable:" + providerStatuses.join(";"));
  }

  async complete(messages, options = {}) {
    const detail = await this.completeDetailed(messages, options);
    return options?.detailed ? detail : detail.text;
  }
}