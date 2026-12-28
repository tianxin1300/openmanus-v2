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

const GIT_BRANCH_WRITE_FLAG_SET = new Set(["-d","-D","-m","-M","-c","-C","--delete","--move","--copy","--force","-f","--set-upstream-to","-u","--unset-upstream","--edit-description","--create-reflog"]);
export function isGitBranchWriteArgs(args = []) {
  const sub = args[0] || "";
  if (sub === "checkout" || sub === "switch") return true;
  if (sub !== "branch") return false;
  const rest = args.slice(1);
  const hasFilter = rest.some((r) => ["--list","-l","--merged","--no-merged","--contains","--no-contains","--points-at"].includes(r.split("=")[0]));
  return rest.some((arg) => {
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (GIT_BRANCH_WRITE_FLAG_SET.has(flag)) return true;
    return !arg.startsWith("-") && !hasFilter;
  });
}

// Git writes the server owns end-to-end (invariant 1/2): branch
// creation, staging, commit and push happen server-side after approval
// when fileWrites land. A model emitting them is expressing write
// intent in the wrong layer; the batch converges (strip + card) or
// regroups with reroute instructions, never ends in a bare refusal
// (2026-12-28 15:08: git commit hard-rejected with a generic message,
// the fallback model treated it as terminal and no card was made).
const SERVER_OWNED_GIT_SUBCOMMANDS = new Set(["add", "commit", "push", "reset", "restore", "rm", "mv", "merge", "rebase", "cherry-pick", "tag"]);
export function isServerOwnedGitCommand(rawCommand) {
  const parsed = tokenizeCommand(String(rawCommand || "").trim());
  if (!parsed.ok || parsed.tokens[0] !== "git") return false;
  const args = parsed.tokens.slice(1);
  return SERVER_OWNED_GIT_SUBCOMMANDS.has(args[0] || "") || isGitBranchWriteArgs(args);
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
    // Invariant 1: the branch is a server fact. Branch writes via git
    // (checkout -b / switch -c / branch <name> / -d/-m/-c ...) are
    // hard-rejected before any approval card, same口径 as create_branch
    // being invisible; read-only branch queries stay allowed.
    if (isGitBranchWriteArgs(args)) return { ok: false, reason: "git_branch_write_blocked" };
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

// Split one commands[] entry on top-level `&&` (outside quotes) so a model
// that emits "mkdir -p docs && git status" gets two validated commands
// instead of a hard rejection. Anything more complex (pipes, redirects,
// `;`, `||`, command substitution, `&&` inside quotes) is NOT split: the
// caller reports it in plain language and asks for a commands array.
export function expandCompoundCommand(rawCommand) {
  const cmd = String(rawCommand || "").trim();
  if (!cmd) return { ok: false, reason: "command_empty", blockedCommand: cmd };
  const segments = [];
  let cur = "", quote = "";
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === "\"" && i + 1 < cmd.length) cur += cmd[++i];
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; cur += ch; continue; }
    if (ch === "&" && cmd[i + 1] === "&") { segments.push(cur); cur = ""; i++; continue; }
    cur += ch;
  }
  if (quote) return { ok: false, reason: "unclosed_quote", blockedCommand: cmd.slice(0, 120) };
  segments.push(cur);
  const parts = segments.map((s) => s.trim()).filter(Boolean);
  if (parts.length !== segments.length || !parts.length) {
    return { ok: false, reason: "compound_command_unsupported", blockedCommand: cmd.slice(0, 120) };
  }
  for (const part of parts) {
    const check = validateWorkspaceCommand(part);
    if (!check.ok) return { ok: false, reason: check.reason, blockedCommand: part.slice(0, 120) };
  }
  return { ok: true, commands: parts };
}

export function commandPolicyHumanMessage(reason, blockedCommand = "") {
  const cmd = String(blockedCommand || "").trim();
  const shown = cmd ? "「" + cmd + "」" : "这条命令";
  if (reason === "shell_metacharacter_blocked" || reason === "compound_command_unsupported") {
    return "不支持复合命令" + shown + "：管道、重定向、; 和 || 不能用，&& 也只能连接简单命令。请把每条命令拆开、放进 commands 数组分别给出，不要用 shell 符号连接。";
  }
  if (String(reason || "").startsWith("binary_not_allowlisted:")) {
    return "命令" + shown + "不在允许列表内（只允许 node/npm/git/ls/cat/grep/mkdir 等常用命令），没有执行。";
  }
  if (String(reason || "").startsWith("dangerous_command_blocked:")) {
    return "命令" + shown + "被安全策略拦截（涉及删除、网络、权限或敏感路径），没有执行。";
  }
  if (reason === "git_branch_write_blocked") return "命令" + shown + "没有执行：分支由服务端生成和确认，不能自己创建、切换或改名分支。不要再编分支名重试；改道：同一次调用把文件写入放进 fileWrites [{path, content}]、commands 只放 git status，服务端批准后先建分支再整批执行并提交。现在就按这个形态在同一回合重发，不要以拒绝收尾。";
  if (String(reason || "").startsWith("git_subcommand_not_allowlisted:")) {
    const sub = String(reason).slice("git_subcommand_not_allowlisted:".length);
    if (SERVER_OWNED_GIT_SUBCOMMANDS.has(sub)) return "命令" + shown + "没有执行：暂存、提交、推送由服务端在批准后自动完成，不需要也不能用 git 命令做。改道：同一次调用把文件写入放进 fileWrites [{path, content}]、commands 只放 git status，批准后服务端先建分支、写文件、提交并回报分支与 SHA。现在就按这个形态在同一回合重发，不要以拒绝收尾。";
  }
  if (reason === "commands_batch_limit_exceeded") return "一次最多执行 " + MAX_COMMANDS_PER_BATCH + " 条命令，请拆成更小的批次。";
  if (reason === "command_too_long") return "命令" + shown + "太长了，请拆短后再发。";
  return "命令" + shown + "没有通过校验（" + String(reason || "command_invalid") + "），没有执行；请检查后把每条命令放进 commands 数组重试。";
}

export function validateCommandBatch(commands) {
  if (!Array.isArray(commands) || commands.length < 1) {
    return { ok: false, reason: "commands_required" };
  }
  const expanded = [];
  for (const raw of commands) {
    const split = expandCompoundCommand(raw);
    if (!split.ok) return { ok: false, reason: split.reason, blockedCommand: split.blockedCommand || String(raw || "").slice(0, 120) };
    expanded.push(...split.commands);
  }
  if (expanded.length > MAX_COMMANDS_PER_BATCH) {
    return { ok: false, reason: "commands_batch_limit_exceeded" };
  }
  const validated = expanded.map((command) => validateWorkspaceCommand(command));
  return { ok: true, commands: validated, commandStrings: expanded };
}

const READ_ONLY_BINARIES = new Set(["ls", "cat", "head", "tail", "wc", "grep", "rg", "pwd", "echo", "test"]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "grep"]);
const GIT_BRANCH_WRITE_FLAGS = new Set([
  "-d", "-D", "-m", "-M", "-c", "-C",
  "--delete", "--move", "--copy", "--force", "-f",
  "--set-upstream-to", "-u", "--unset-upstream", "--edit-description",
  "--create-reflog",
]);
const GIT_BRANCH_READ_FLAGS = new Set([
  "--show-current", "--list", "-l", "-a", "--all", "-r", "--remotes",
  "-v", "-vv", "--verbose", "--merged", "--no-merged", "--contains",
  "--no-contains", "--points-at", "--sort", "--format", "--abbrev",
  "--no-abbrev", "--color", "--no-color", "--column", "--no-column",
]);
const FIND_MUTATING_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);

function isReadOnlyGitArgs(args = []) {
  const sub = args[0] || "";
  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return true;
  if (sub !== "branch") return false;
  const rest = args.slice(1);
  if (!rest.length) return true;
  for (const arg of rest) {
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (GIT_BRANCH_WRITE_FLAGS.has(flag)) return false;
    if (arg.startsWith("-")) {
      if (!GIT_BRANCH_READ_FLAGS.has(flag)) return false;
      continue;
    }
    // Positional args are only safe when paired with an explicit read-only filter flag.
    const hasFilterFlag = rest.some((r) => ["--list", "-l", "--merged", "--no-merged", "--contains", "--no-contains", "--points-at"].includes(r.split("=")[0]));
    if (!hasFilterFlag) return false;
  }
  return true;
}

export function classifyWorkspaceCommand(rawCommand) {
  const check = validateWorkspaceCommand(rawCommand);
  if (!check.ok) return { ...check, mode: "blocked", readOnly: false };
  const { binary, args } = check;
  if (check.dryRun) return { ...check, mode: "write_gated", readOnly: false };
  if (READ_ONLY_BINARIES.has(binary)) return { ...check, mode: "read_only", readOnly: true };
  if (binary === "git" && isReadOnlyGitArgs(args)) return { ...check, mode: "read_only", readOnly: true };
  if (binary === "find" && !args.some((a) => FIND_MUTATING_FLAGS.has(a))) return { ...check, mode: "read_only", readOnly: true };
  if (binary === "node" && args.length === 1 && (args[0] === "--version" || args[0] === "-v")) return { ...check, mode: "read_only", readOnly: true };
  if (binary === "npm" && ["ls", "audit", "--version", "-v"].includes(args[0])) return { ...check, mode: "read_only", readOnly: true };
  return { ...check, mode: "write_gated", readOnly: false };
}

export function isReadOnlyWorkspaceCommand(rawCommand) {
  return classifyWorkspaceCommand(rawCommand).readOnly;
}

export function isReadOnlyCommandBatch(commands) {
  if (!Array.isArray(commands) || !commands.length) return false;
  return commands.every((item) => {
    const raw = typeof item === "string" ? item : item?.command;
    return isReadOnlyWorkspaceCommand(raw);
  });
}

