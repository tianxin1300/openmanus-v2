import {
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  closeSync,
  chownSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";

const [sourceDir, resultDir, commandCountRaw] = process.argv.slice(2);
if (!sourceDir || !resultDir || !/^\d+$/.test(commandCountRaw || "")) {
  throw new Error("runner_result_collect_arguments_invalid");
}
const commandCount = Number(commandCountRaw);
const sourceStat = lstatSync(sourceDir);
const resultStat = lstatSync(resultDir);
if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
  throw new Error("runner_result_source_directory_invalid");
}
if (!resultStat.isDirectory() || resultStat.isSymbolicLink()) {
  throw new Error("runner_result_destination_directory_invalid");
}
if (readdirSync(resultDir).length !== 0) {
  throw new Error("runner_result_destination_not_empty");
}

const names = readdirSync(sourceDir);
if (names.length === 0) throw new Error("runner_result_file_list_empty");
const allowed = /^(?:command-\d+-(?:stdout|stderr)\.log|workspace-exec-result\.json)$/;
const collected = [];
let logCount = 0;
for (const name of names) {
  if (!allowed.test(name)) throw new Error("runner_result_filename_invalid");
  const fd = openSync(join(sourceDir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("runner_result_entry_not_regular_file");
    if (name.startsWith("command-")) logCount += 1;
    const bytes = readFileSync(fd);
    if (name === "workspace-exec-result.json" && bytes.byteLength > 2 * 1024 * 1024) {
      throw new Error("runner_result_json_too_large");
    }
    collected.push([name, bytes]);
  } finally {
    closeSync(fd);
  }
}
if (commandCount > 0 && logCount === 0) {
  throw new Error("runner_result_command_logs_missing");
}
const uid = process.env.RUNNER_UID === undefined ? null : Number(process.env.RUNNER_UID);
const gid = process.env.RUNNER_GID === undefined ? null : Number(process.env.RUNNER_GID);
if ((uid !== null && !Number.isInteger(uid)) || (gid !== null && !Number.isInteger(gid))) {
  throw new Error("runner_result_owner_invalid");
}
for (const [name, bytes] of collected) {
  const path = join(resultDir, name);
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  chmodSync(path, 0o600);
  if (uid !== null && gid !== null) chownSync(path, uid, gid);
}
chmodSync(resultDir, 0o700);
if (uid !== null && gid !== null) chownSync(resultDir, uid, gid);
console.log("runner_result_files_collected=" + collected.length);
