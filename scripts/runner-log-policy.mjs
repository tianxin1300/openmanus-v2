import { appendFileSync } from "node:fs";

export const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_LOG_BYTES = 20 * 1024 * 1024;

export function redactLogText(value) {
  return String(value)
    .replace(/(authorization\s*:\s*bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret)\s*[:=]\s*)["']?[^,\s"']+/gi, "$1[REDACTED]");
}

export function createLogBudget() {
  return { totalBytes: 0, fileBytes: new Map() };
}

export function appendBoundedLog(budget, filePath, chunk) {
  if (!budget || !(budget.fileBytes instanceof Map) || typeof filePath !== "string" || !filePath) {
    throw new TypeError("runner_log_budget_invalid");
  }
  const text = redactLogText(chunk);
  const bytes = new TextEncoder().encode(text).byteLength;
  const currentFileBytes = budget.fileBytes.get(filePath) || 0;
  if (currentFileBytes + bytes > MAX_LOG_FILE_BYTES || budget.totalBytes + bytes > MAX_TOTAL_LOG_BYTES) {
    return { ok: false, error: "runner_log_size_limit_exceeded", bytes: 0, text: "" };
  }
  appendFileSync(filePath, text);
  budget.fileBytes.set(filePath, currentFileBytes + bytes);
  budget.totalBytes += bytes;
  return { ok: true, bytes, text };
}
