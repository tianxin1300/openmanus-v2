// Approval content binding (Network-AI-style design, no dependency):
// the card shows exactly what will be written (path, byte count,
// SHA-256, sanitized preview), approval binds to those hashes, and the
// server re-verifies before execution. Any drift rejects the whole
// batch and demands a fresh approval. Audit/history keep only byte
// counts and hashes; previews live only on the pending card.
import { redactAllSecrets } from "../providers/keys.mjs";

const PREVIEW_LIMIT = 2000;
const SECRET_PATTERNS = [
  [/(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g, "$1 [redacted] $2"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/g, "$1[redacted]"],
  [/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[redacted]"],
  [/((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret|private[_-]?key)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[redacted]"],
];

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text ?? "")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function sanitizePreview(content, env = null) {
  let text = String(content ?? "");
  if (env) text = redactAllSecrets(text, env);
  for (const [re, replacement] of SECRET_PATTERNS) text = text.replace(re, replacement);
  // Escape invisible/control characters so the preview cannot hide
  // content from the approver (bidi overrides, zero-width, C0/C1).
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  text = text.replace(/\r/g, "\\r");
  const omittedChars = Math.max(0, text.length - PREVIEW_LIMIT);
  return {
    preview: omittedChars ? text.slice(0, PREVIEW_LIMIT) : text,
    previewTruncated: omittedChars > 0,
    omittedChars,
  };
}

export async function buildFileWritePreviews(fileWrites = [], env = null) {
  const previews = [];
  for (const write of Array.isArray(fileWrites) ? fileWrites : []) {
    if (!write?.path) continue;
    const content = String(write.content ?? "");
    previews.push({
      path: String(write.path),
      bytes: new TextEncoder().encode(content).length,
      sha256: await sha256Hex(content),
      ...sanitizePreview(content, env),
    });
  }
  return previews;
}

// Canonical binding over the whole batch: every command, the patch blob
// and each fileWrite's path/bytes/hash. Stored in pendingAction and on
// the card; execution re-derives it and compares.
export async function buildApprovalBinding({ commands = [], fileWrites = [], patchBlobSha = "" } = {}) {
  const files = [];
  for (const write of Array.isArray(fileWrites) ? fileWrites : []) {
    if (!write?.path) continue;
    const content = String(write.content ?? "");
    files.push({
      path: String(write.path),
      bytes: new TextEncoder().encode(content).length,
      sha256: await sha256Hex(content),
    });
  }
  const canonical = JSON.stringify({
    commands: (Array.isArray(commands) ? commands : []).map((c) => String(c)),
    patchBlobSha: String(patchBlobSha || ""),
    files,
  });
  return { version: 1, batchSha256: await sha256Hex(canonical), files };
}

export async function verifyApprovalBinding(binding, current = {}) {
  if (!binding?.batchSha256) return { ok: false, reasons: ["审批绑定缺失（旧卡片），需要重新审批"] };
  const reasons = [];
  const now = await buildApprovalBinding(current);
  const boundByPath = new Map((binding.files || []).map((f) => [f.path, f]));
  const nowByPath = new Map(now.files.map((f) => [f.path, f]));
  for (const [path, bound] of boundByPath) {
    const cur = nowByPath.get(path);
    if (!cur) reasons.push("文件 " + path + " 已消失");
    else if (cur.sha256 !== bound.sha256 || cur.bytes !== bound.bytes) reasons.push("文件 " + path + " 内容已变化（批准时 SHA-256 " + bound.sha256.slice(0, 12) + "…，现在 " + cur.sha256.slice(0, 12) + "…）");
  }
  for (const path of nowByPath.keys()) {
    if (!boundByPath.has(path)) reasons.push("新增了未批准的文件 " + path);
  }
  if (!reasons.length && now.batchSha256 !== binding.batchSha256) reasons.push("整批命令已变化");
  return { ok: reasons.length === 0, reasons };
}

// Instruction files steer future agent behaviour; writing them always
// needs an approval card, never a read-only/low-risk shortcut. Pure
// reads are not blocked.
const INSTRUCTION_FILE_RE = /(^|\/)(CLAUDE\.md|AGENTS\.md|GEMINI\.md)$|(^|\/)\.cursor\/rules(\/|$)|(^|\/)\.codex(\/|$)|(^|\/)\.gemini(\/|$)|(^|\/)\.git\/hooks(\/|$)|(^|\/)\.husky(\/|$)/i;

export function isInstructionFilePath(path) {
  return INSTRUCTION_FILE_RE.test(String(path || "").replace(/\\/g, "/"));
}

export function batchTouchesInstructionFiles({ commands = [], fileWrites = [] } = {}) {
  if ((Array.isArray(fileWrites) ? fileWrites : []).some((w) => isInstructionFilePath(w?.path))) return true;
  // Write-shaped commands naming an instruction file (cp/mv/mkdir/node
  // scripts) count; read-only verbs (cat/grep/ls/head/tail/wc) do not.
  const readOnlyBins = new Set(["cat", "grep", "rg", "ls", "head", "tail", "wc", "echo", "pwd", "test", "find"]);
  return (Array.isArray(commands) ? commands : []).some((raw) => {
    const tokens = String(raw || "").trim().split(/\s+/).filter(Boolean);
    if (!tokens.length || readOnlyBins.has(tokens[0])) return false;
    if (tokens[0] === "git" && ["status", "diff", "log", "show", "ls-files", "grep", "rev-parse"].includes(tokens[1])) return false;
    return tokens.slice(1).some((t) => isInstructionFilePath(t.replace(/^["']|["']$/g, "")));
  });
}
