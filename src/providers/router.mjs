import { isRetryableStatus } from "./keys.mjs";

function defaultSleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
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
    this.history = [];
    this.provider = groups[0]?.provider || "unknown";
    this.model = groups[0]?.models?.[0] || "unknown";
  }

  async complete(messages) {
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
            const text = await client.complete(messages);
            if (typeof text === "string" && text.trim()) {
              this.lastUsed = { provider: group.provider, model };
              this.provider = group.provider;
              this.model = model;
              this.history.push({ provider: group.provider, model });
              return text;
            }
            statuses.push("empty");
          } catch (error) {
            const status = Number.isInteger(error?.status) ? error.status : null;
            const code = status !== null ? String(status) : "network";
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
              // All keys for this model returned 429; fail over directly to the next provider.
              if (status === 429) {
                stopProvider = true;
                break;
              }
              continue;
            }

            // Network error: rotate key, then try next model/provider.
            if (status === null) continue;

            // Auth errors (401/403): rotate key; if last key, skip remaining models of same provider.
            if (status === 401 || status === 403) {
              if (!hasMoreKeysInModel) stopProvider = true;
              continue;
            }

            // Model/request errors (404/400/402/422): skip remaining keys for this broken model, try next model.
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
}
