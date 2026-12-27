import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { appendBoundedLog, createLogBudget, redactLogText } from "./runner-log-policy.mjs";

const workspaceDir = resolve(process.env.WORKSPACE_DIR || process.cwd());
const resultDir = resolve(process.env.RUNNER_TEMP || "");
const taskId = String(process.env.TASK_ID || "");
const toolCallId = String(process.env.TOOL_CALL_ID || "");
const targetBranch = String(process.env.TARGET_BRANCH || "");
const timeoutMs = Math.min(300000, Math.max(10000, Number(process.env.TIMEOUT_SEC || "120") * 1000));
const results = [];
const budget = createLogBudget();
let beforeSha = "";
let afterSha = "";
let failed = false;
let activeChild = null;
let residualProcesses = 0;
// Stop means the whole process group dies, not just the direct child:
// commands spawn detached (own group) and termination signals the
// group, escalates to SIGKILL, then counts what is still alive.
function killProcessGroup(child, signal) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
}
function countResidual(child) {
  if (!child?.pid) return 0;
  try { process.kill(-child.pid, 0); return 1; } catch { return 0; }
}
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    if (activeChild) {
      killProcessGroup(activeChild, "SIGTERM");
      setTimeout(() => killProcessGroup(activeChild, "SIGKILL"), 3000).unref?.();
    }
  });
}

if (!resultDir || resultDir === workspaceDir) throw new Error("runner_result_directory_invalid");
mkdirSync(resultDir, { recursive: true });

function ensureLog(index, stream) {
  const path = join(resultDir, "command-" + index + "-" + stream + ".log");
  if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
  return path;
}
function appendLog(index, stream, value) {
  const path = ensureLog(index, stream);
  const text = redactLogText(String(value || ""));
  if (!text) return "";
  const written = appendBoundedLog(budget, path, text);
  if (!written.ok) throw new Error("runner_log_size_limit_exceeded");
  return written.text;
}
function emit(type, data) {
  process.stdout.write(JSON.stringify({ type, data: JSON.parse(redactLogText(JSON.stringify(data))) }) + "\n");
}
function git(args) {
  return spawnSync("git", args, {
    cwd: workspaceDir,
    encoding: "utf8",
    env: process.env,
    maxBuffer: 1024 * 1024
  });
}
function failResult(command, exitCode, stdout, stderr, code) {
  const safeOut = redactLogText(String(stdout || "")).slice(-8000);
  const safeErr = redactLogText(String(stderr || code || "runner_execution_failed")).slice(-4000);
  appendLog(0, "stdout", safeOut);
  appendLog(0, "stderr", safeErr);
  results.push({ command, exitCode: Number.isInteger(exitCode) ? exitCode : 1, timedOut: false, stdout: safeOut, stderr: safeErr, error: code || null });
  emit("command.finished", { index: 0, command, exitCode: Number.isInteger(exitCode) ? exitCode : 1, timedOut: false, durationMs: 0 });
  failed = true;
}
async function runCommand(binary, args, index, command) {
  const stdoutPath = ensureLog(index, "stdout");
  const stderrPath = ensureLog(index, "stderr");
  const startedAt = Date.now();
  const tails = { stdout: "", stderr: "" };
  const pending = { stdout: "", stderr: "" };
  let logError = null;
  const child = spawn(binary, args, { cwd: workspaceDir, env: process.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  activeChild = child;
  const killTimer = setTimeout(() => { killProcessGroup(child, "SIGTERM"); setTimeout(() => killProcessGroup(child, "SIGKILL"), 3000).unref?.(); }, timeoutMs);
  const consume = (stream) => (chunk) => {
    try {
      const appended = appendBoundedLog(budget, stream === "stdout" ? stdoutPath : stderrPath, chunk);
      if (!appended.ok) {
        logError = "runner_log_size_limit_exceeded";
        killProcessGroup(child, "SIGTERM");
        return;
      }
      const value = appended.text;
      tails[stream] = (tails[stream] + value).slice(stream === "stdout" ? -8000 : -4000);
      const parts = (pending[stream] + value).split("\n");
      pending[stream] = parts.pop();
      if (parts.length) emit("output", { index, stream, lines: parts });
    } catch (error) {
      logError = String(error?.message || "runner_log_write_failed");
      killProcessGroup(child, "SIGTERM");
    }
  };
  child.stdout.on("data", consume("stdout"));
  child.stderr.on("data", consume("stderr"));
  let spawnError = null;
  child.on("error", (error) => { spawnError = error; });
  const exitCode = await new Promise((resolveExit) => child.on("close", (code) => resolveExit(code ?? 1)));
  clearTimeout(killTimer);
  residualProcesses = countResidual(child);
  if (residualProcesses) { killProcessGroup(child, "SIGKILL"); await new Promise((r) => setTimeout(r, 200)); residualProcesses = countResidual(child); }
  activeChild = null;
  for (const stream of ["stdout", "stderr"]) if (pending[stream]) emit("output", { index, stream, lines: [pending[stream]] });
  const durationMs = Date.now() - startedAt;
  const timedOut = durationMs >= timeoutMs - 100 && exitCode !== 0;
  const error = logError || (spawnError ? String(spawnError.message || "runner_spawn_failed") : null);
  const item = {
    command: redactLogText(command),
    exitCode,
    timedOut,
    stdout: tails.stdout,
    stderr: tails.stderr,
    ...(error ? { error } : {})
  };
  results.push(item);
  emit("command.finished", { index, command, exitCode, timedOut, durationMs });
  return item;
}

async function main() {
  const originalCommands = JSON.parse(process.env.COMMANDS_JSON || "[]");
  if (!Array.isArray(originalCommands) || originalCommands.length < 1 || originalCommands.length > 20) {
    failResult("validate commands", 2, "", "commands_count_out_of_range", "commands_count_out_of_range");
    return;
  }
  if (!existsSync(workspaceDir)) {
    failResult("stat workspace", 126, "", "workspace_directory_missing_or_inaccessible", "workspace_directory_missing_or_inaccessible");
    return;
  }
  process.chdir(workspaceDir);
  const head = git(["rev-parse", "HEAD"]);
  if (head.status !== 0) {
    failResult("git rev-parse HEAD", head.status ?? 128, head.stdout, head.stderr, "runner_git_head_unavailable");
    return;
  }
  beforeSha = String(head.stdout || "").trim();
  const branch = git(["branch", "--show-current"]);
  const actualBranch = String(branch.stdout || "").trim();
  if (branch.status !== 0 || actualBranch !== targetBranch) {
    const details = "runner_task_branch_mismatch expected=" + targetBranch + " actual=" + actualBranch;
    failResult("git branch --show-current", branch.status === 0 ? 128 : branch.status, branch.stdout, String(branch.stderr || details) + "\n" + details, "runner_task_branch_mismatch");
    return;
  }
  let commands = originalCommands.slice();
  const patchPath = String(process.env.PATCH_FILE || "");
  if (patchPath && existsSync(patchPath)) {
    if (commands.length > 18) {
      failResult("validate patch command budget", 2, "", "patch_command_budget_exceeded", "patch_command_budget_exceeded");
      return;
    }
    commands = [
      { command: "git apply --check [verified patch blob]", binary: "git", args: ["apply", "--check", patchPath] },
      { command: "git apply [verified patch blob]", binary: "git", args: ["apply", patchPath] },
      ...commands
    ];
  }
  const allowedBins = new Set(["node", "npm", "git", "ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "echo", "pwd", "test", "mkdir", "cp", "mv"]);
  const allowedGit = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "add", "branch", "grep", "stash", "apply"]);
  const allowedNpm = new Set(["test", "run", "ci", "ls", "audit", "--version"]);
  const allowedNpmScripts = new Set(["test", "build", "lint", "typecheck", "check"]);
  const nodeDeniedFlags = new Set(["-e", "--eval", "-p", "--print"]);
  const deniedRe = /(?:\b(?:curl|wget|fetch|nc|ncat|netcat|telnet|ssh|scp|sftp|rsync|sudo|su|doas|chmod|chown|chgrp|mount|umount|chroot|mkfs|fdisk|dd|shutdown|reboot|halt|poweroff|killall|pkill|eval|exec|source|printenv|env|export|set)\b|\brm\b|\bgit\s+push\b|\bgit\s+reset\s+--hard\b|\bterraform\s+destroy\b|\bkubectl\s+delete\b|(?:^|[\s/])(?:\.env|\.ssh|\.aws|\.npmrc|\.git-credentials|id_rsa|id_ed25519|secrets?\.json)(?:$|[\s/])|\.\.(?:\/|$)|[;&|\x60<>]|\$\(|\$\{)/i;
  const readOnly = process.env.READ_ONLY === "true";
  const readOnlyBins = new Set(["ls", "cat", "head", "tail", "wc", "grep", "rg", "pwd", "echo", "test"]);
  const readOnlyGit = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "grep"]);
  const branchWriteFlags = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "--force", "-f", "--set-upstream-to", "-u", "--unset-upstream", "--edit-description", "--create-reflog"]);
  const branchReadFlags = new Set(["--show-current", "--list", "-l", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--merged", "--no-merged", "--contains", "--no-contains", "--points-at", "--sort", "--format", "--abbrev", "--no-abbrev", "--color", "--no-color", "--column", "--no-column"]);
  const findWriteFlags = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);
  for (let index = 0; index < commands.length; index++) {
    const item = commands[index];
    const command = typeof item?.command === "string" ? item.command : "";
    const binary = typeof item?.binary === "string" ? item.binary : "";
    const args = Array.isArray(item?.args) ? item.args : null;
    if (!command || !allowedBins.has(binary) || !args || args.some((arg) => typeof arg !== "string" || arg.length > 512 || /[\r\n\0]/.test(arg)) || deniedRe.test(command)) {
      failResult(command || "validate command", 126, "", "command_blocked_by_runner_policy", "command_blocked_by_runner_policy");
      return;
    }
    if (binary === "git" && !allowedGit.has(args[0])) {
      failResult(command, 126, "", "git_subcommand_not_allowlisted:" + String(args[0] || "none"), "git_subcommand_not_allowlisted");
      return;
    }
    if (binary === "npm" && (!allowedNpm.has(args[0]) || (args[0] === "run" && !allowedNpmScripts.has(args[1])))) {
      failResult(command, 126, "", "npm_subcommand_not_allowlisted", "npm_subcommand_not_allowlisted");
      return;
    }
    if (binary === "node" && args.some((arg) => nodeDeniedFlags.has(arg))) {
      failResult(command, 126, "", "node_inline_eval_blocked", "node_inline_eval_blocked");
      return;
    }
    if (readOnly) {
      const ok = readOnlyBins.has(binary)
        || (binary === "git" && (readOnlyGit.has(args[0]) || (args[0] === "branch" && args.slice(1).every((arg) => !branchWriteFlags.has(arg.split("=")[0]) && (!arg.startsWith("-") || branchReadFlags.has(arg.split("=")[0]))))))
        || (binary === "find" && !args.some((arg) => findWriteFlags.has(arg)))
        || (binary === "node" && args.length === 1 && ["--version", "-v"].includes(args[0]))
        || (binary === "npm" && ["ls", "audit", "--version", "-v"].includes(args[0]));
      if (!ok) {
        failResult(command, 126, "", "command_denied_in_readonly_mode", "command_denied_in_readonly_mode");
        return;
      }
    }
    emit("command.started", { index, command });
    const result = await runCommand(binary, args, index, command);
    if (result.exitCode !== 0 || result.timedOut || result.error) {
      failed = true;
      break;
    }
  }
  const after = git(["rev-parse", "HEAD"]);
  afterSha = after.status === 0 ? String(after.stdout || "").trim() : beforeSha;
}

try {
  await main();
} catch (error) {
  const message = String(error?.message || "runner_execution_unexpected_failure").slice(0, 1000);
  if (!results.length) failResult("runner execution preflight", 1, "", message, "runner_execution_unexpected_failure");
  else failed = true;
} finally {
  if (!results.length) failResult("runner execution", 1, "", "runner_execution_produced_no_result", "runner_execution_produced_no_result");
  const finalResult = {
    taskId,
    toolCallId,
    beforeSha,
    afterSha: afterSha || beforeSha,
    changedPaths: [],
    residualProcesses,
    ok: !failed,
    exitCode: failed ? (results.at(-1)?.exitCode || 1) : 0,
    stdout: results.map((item) => item.stdout || "").filter(Boolean).join("\n").slice(-8000),
    stderr: results.map((item) => item.stderr || "").filter(Boolean).join("\n").slice(-4000),
    results
  };
  writeFileSync(join(resultDir, "workspace-exec-result.json"), JSON.stringify(finalResult, null, 2), { mode: 0o600 });
  if (failed) process.exitCode = 1;
}