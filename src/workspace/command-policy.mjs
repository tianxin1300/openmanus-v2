export const ALLOWED_BINARIES = Object.freeze([
  "node",
  "npm",
  "git",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "find",
  "echo",
  "pwd",
  "test",
  "mkdir",
  "cp",
  "mv",
]);

const ALLOWED_BINARY_SET = new Set(ALLOWED_BINARIES);
const MAX_COMMANDS_PER_BATCH = 20;
const MAX_COMMAND_LENGTH = 512;

const SHELL_META_RE = /[;&|`<>]|\$\(|\$\{|[\r\n\0]/;
const DANGEROUS_PATTERNS = Object.freeze([
  ["destructive_rm", /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive|--no-preserve-root)\b/i],
  ["network_fetch_exec", /\b(?:curl|wget|fetch|nc|ncat|netcat|telnet|ssh|scp|sftp|rsync)\b/i],
  ["privilege_escalation", /\b(?:sudo|su|doas|chmod|chown|chgrp|mount|umount|chroot)\b/i],
  ["disk_or_system_op", /\b(?:mkfs|fdisk|dd|shutdown|reboot|halt|poweroff|killall|pkill)\b/i],
  ["dynamic_eval", /\b(?:eval|exec|source)\b/i],
  ["secret_exfiltration", /\b(?:printenv|env|export|set)\b|\$[A-Z_]*(?:TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL)[A-Z_]*/i],
  ["sensitive_path", /(?:^|[\s/])(?:\.env|\.ssh|\.aws|\.npmrc|\.git-credentials|id_rsa|id_ed25519|secrets?\.json)/i],
  ["protected_git_push", /\bgit\s+push\b.*(?:--force|-f|\bmain\b|\bmaster\b)/i],
  ["path_traversal", /(?:^|[\s/])\.\.(?:\/|$)/],
]);

const GIT_ALLOWED_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "add",
  "branch",
  "grep",
  "stash",
]);

const NODE_DENIED_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);

export function tokenizeCommand(command) {
  const input = String(command || "").trim();
  const tokens = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === "\"" && i + 1 < input.length) cur += input[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (quote) return { ok: false, reason: "unclosed_quote" };
  if (cur) tokens.push(cur);
  return { ok: true, tokens };
}

export function validateWorkspaceCommand(rawCommand) {
  if (typeof rawCommand !== "string") {
    return { ok: false, reason: "command_must_be_string" };
  }
  const cmd = rawCommand.trim();
  if (!cmd) return { ok: false, reason: "command_empty" };
  if (cmd.length > MAX_COMMAND_LENGTH) return { ok: false, reason: "command_too_long" };
  if (SHELL_META_RE.test(cmd)) {
    return { ok: false, reason: "shell_metacharacter_blocked" };
  }
  for (const [label, re] of DANGEROUS_PATTERNS) {
    if (re.test(cmd)) {
      return { ok: false, reason: "dangerous_command_blocked:" + label };
    }
  }
  const parsed = tokenizeCommand(cmd);
  if (!parsed.ok || !parsed.tokens.length) {
    return { ok: false, reason: parsed.reason || "command_parse_failed" };
  }
  const [bin, ...args] = parsed.tokens;
  const safeWranglerDryRun = (bin === "npx" && args.length === 4 && args[0] === "--yes" && args[1] === "wrangler@4" && args[2] === "deploy" && args[3] === "--dry-run")
    || (bin === "wrangler" && args.length === 2 && args[0] === "deploy" && args[1] === "--dry-run");
  if (safeWranglerDryRun) return { ok: true, command: cmd, binary: bin, args, dryRun: true };
  if (!ALLOWED_BINARY_SET.has(bin)) {
    return { ok: false, reason: "binary_not_allowlisted:" + bin };
  }
  if (bin === "git") {
    const sub = args[0] || "";
    if (!GIT_ALLOWED_SUBCOMMANDS.has(sub)) {
      return { ok: false, reason: "git_subcommand_not_allowlisted:" + (sub || "none") };
    }
  }
  if (bin === "node" && args.some((a) => NODE_DENIED_FLAGS.has(a))) {
    return { ok: false, reason: "node_inline_eval_blocked" };
  }
  if (bin === "npm" && args[0] && !["test", "run", "ci", "ls", "audit", "--version"].includes(args[0])) {
    return { ok: false, reason: "npm_subcommand_not_allowlisted:" + args[0] };
  }
  if (bin === "npm" && args[0] === "run" && !["test", "build", "lint", "typecheck", "check"].includes(args[1])) {
    return { ok: false, reason: "npm_script_not_allowlisted:" + (args[1] || "none") };
  }
  return { ok: true, command: cmd, binary: bin, args };
}

export function validateCommandBatch(commands) {
  if (!Array.isArray(commands) || commands.length < 1) {
    return { ok: false, reason: "commands_required" };
  }
  if (commands.length > MAX_COMMANDS_PER_BATCH) {
    return { ok: false, reason: "commands_batch_limit_exceeded" };
  }
  const validated = [];
  for (const raw of commands) {
    const check = validateWorkspaceCommand(raw);
    if (!check.ok) return { ok: false, reason: check.reason, blockedCommand: String(raw || "").slice(0, 120) };
    validated.push(check);
  }
  return { ok: true, commands: validated };
}
