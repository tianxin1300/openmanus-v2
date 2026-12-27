import {
  constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync,
  writeFileSync, closeSync, chownSync, chmodSync, mkdirSync,
} from "node:fs";
import { join } from "node:path";

const [sourceDir, resultDir, commandCountRaw, exitCodeRaw = "1", stderrFile = ""] = process.argv.slice(2);
if (!sourceDir || !resultDir || !/^\d+$/.test(commandCountRaw || "")) {
  throw new Error("runner_result_collect_arguments_invalid");
}
const commandCount = Number(commandCountRaw);
const exitCode = /^\d+$/.test(exitCodeRaw) ? Number(exitCodeRaw) : 1;
const uid = process.env.RUNNER_UID === undefined ? null : Number(process.env.RUNNER_UID);
const gid = process.env.RUNNER_GID === undefined ? null : Number(process.env.RUNNER_GID);
if ((uid !== null && !Number.isInteger(uid)) || (gid !== null && !Number.isInteger(gid))) {
  throw new Error("runner_result_owner_invalid");
}
mkdirSync(resultDir, { recursive: true });
const resultStat = lstatSync(resultDir);
if (!resultStat.isDirectory() || resultStat.isSymbolicLink()) throw new Error("runner_result_destination_directory_invalid");
if (readdirSync(resultDir).length !== 0) throw new Error("runner_result_destination_not_empty");

function owner(path) {
  chmodSync(path, path === resultDir ? 0o700 : 0o600);
  if (uid !== null && gid !== null) chownSync(path, uid, gid);
}
function fallback(reason, stdout = "", stderr = "") {
  const safeStdout = String(stdout || "").slice(-8000);
  const safeStderr = String(stderr || reason || "runner_execution_failed").slice(-4000);
  const outPath = join(resultDir, "command-0-stdout.log");
  const errPath = join(resultDir, "command-0-stderr.log");
  writeFileSync(outPath, safeStdout, { flag: "wx", mode: 0o600 });
  writeFileSync(errPath, safeStderr, { flag: "wx", mode: 0o600 });
  writeFileSync(join(resultDir, "workspace-exec-result.json"), JSON.stringify({
    ok: false, exitCode: exitCode || 1, beforeSha: "", afterSha: "", changedPaths: [],
    stdout: safeStdout, stderr: safeStderr,
    collectorError: reason,
    results: [{ command: "runner sandbox execution", exitCode: exitCode || 1, timedOut: false, stdout: safeStdout, stderr: safeStderr, error: reason }]
  }, null, 2), { flag: "wx", mode: 0o600 });
  for (const path of [outPath, errPath, join(resultDir, "workspace-exec-result.json")]) owner(path);
  owner(resultDir);
  console.log("runner_result_fallback_created=" + reason);
}
function readFallbackStderr() {
  if (!stderrFile) return "";
  try { return readFileSync(stderrFile, "utf8").slice(-4000); } catch { return ""; }
}

let sourceStat;
try { sourceStat = lstatSync(sourceDir); }
catch { fallback("runner_result_source_directory_missing", "", readFallbackStderr()); process.exit(1); }
if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
  fallback("runner_result_source_directory_invalid", "", readFallbackStderr());
  process.exit(1);
}
const names = readdirSync(sourceDir);
const allowed = /^(?:command-\d+-(?:stdout|stderr)\.log|workspace-exec-result\.json)$/;
const collected = [];
let logCount = 0;
try {
  for (const name of names) {
    if (!allowed.test(name)) throw new Error("runner_result_filename_invalid");
    let fd;
    try {
      fd = openSync(join(sourceDir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!fstatSync(fd).isFile()) throw new Error("runner_result_entry_not_regular_file");
      if (name.startsWith("command-")) logCount += 1;
      const bytes = readFileSync(fd);
      if (name === "workspace-exec-result.json" && bytes.byteLength > 2 * 1024 * 1024) throw new Error("runner_result_json_too_large");
      collected.push([name, bytes]);
    } catch (error) {
      if (error?.code === "ELOOP" || error?.code === "EISDIR") throw new Error("runner_result_entry_not_regular_file");
      throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  if (names.length === 0) throw new Error("runner_result_file_list_empty");
  if (commandCount > 0 && logCount === 0) throw new Error("runner_result_command_logs_missing");
  const resultFile = collected.find(([name]) => name === "workspace-exec-result.json");
  if (!resultFile) throw new Error("runner_result_json_missing");
} catch (error) {
  fallback(String(error?.message || "runner_result_collection_invalid"), "", readFallbackStderr());
  process.exit(1);
}
for (const [name, bytes] of collected) {
  const path = join(resultDir, name);
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  owner(path);
}
owner(resultDir);
console.log("runner_result_files_collected=" + collected.length);