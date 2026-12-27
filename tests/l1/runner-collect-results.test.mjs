import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sanitizeRunnerArtifacts } from "../../scripts/runner-log-policy.mjs";

const collector = new URL("../../scripts/runner-collect-results.mjs", import.meta.url);

function buildManifest(directory) {
  const files = readdirSync(directory)
    .filter((name) => /^command-\d+-(stdout|stderr)\.log$/.test(name))
    .sort((a, b) => {
      const ai = Number(a.match(/^command-(\d+)-/)[1]);
      const bi = Number(b.match(/^command-(\d+)-/)[1]);
      return ai - bi || a.localeCompare(b);
    })
    .map((name) => {
      const bytes = readFileSync(join(directory, name));
      return {
        name,
        size_bytes: bytes.length,
        total_lines: bytes.toString("utf8").split("\n").length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    });
  if (files.length === 0) throw new Error("runner_result_command_logs_missing");
  writeFileSync(join(directory, "workspace-exec-manifest.json"), JSON.stringify({ version: 1, files }, null, 2));
  return files;
}

test("Runner collects sandbox logs into the single sanitized manifest and upload directory", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-result-transfer-"));
  const sandbox = join(root, "sandbox");
  const result = join(root, "result");
  try {
    mkdirSync(sandbox);
    mkdirSync(result);
    writeFileSync(join(sandbox, "command-0-stdout.log"), "Authorization: Bearer sandbox-secret\noutput\n");
    writeFileSync(join(sandbox, "command-0-stderr.log"), "warning\n");
    writeFileSync(join(sandbox, "workspace-exec-result.json"), JSON.stringify({ results: [{ stdout: "sandbox-secret" }] }));
    execFileSync(process.execPath, [collector.pathname, sandbox, result, "1"]);
    sanitizeRunnerArtifacts(result);
    const manifestFiles = buildManifest(result);
    const stdout = readFileSync(join(result, "command-0-stdout.log"), "utf8");
    assert.doesNotMatch(stdout, /sandbox-secret/);
    assert.match(stdout, /\[REDACTED\]/);
    assert.deepEqual(manifestFiles.map((item) => item.name), ["command-0-stderr.log", "command-0-stdout.log"]);
    const uploadFiles = readdirSync(result).sort();
    assert.deepEqual(uploadFiles, ["command-0-stderr.log", "command-0-stdout.log", "workspace-exec-manifest.json", "workspace-exec-result.json"].sort());
    assert.equal(JSON.parse(readFileSync(join(result, "workspace-exec-manifest.json"), "utf8")).files.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Runner result collection rejects symlinks, directories, and unexpected filenames", () => {
  for (const kind of ["symlink", "directory", "unexpected"]) {
    const root = mkdtempSync(join(tmpdir(), "runner-result-invalid-"));
    const sandbox = join(root, "sandbox");
    const result = join(root, "result");
    try {
      mkdirSync(sandbox);
      mkdirSync(result);
      if (kind === "symlink") {
        const target = join(root, "outside.log");
        writeFileSync(target, "outside");
        symlinkSync(target, join(sandbox, "command-0-stdout.log"));
      } else if (kind === "directory") {
        mkdirSync(join(sandbox, "nested"));
      } else {
        writeFileSync(join(sandbox, "extra.txt"), "not allowed");
      }
      const attempt = spawnSync(process.execPath, [collector.pathname, sandbox, result, "1"], { encoding: "utf8" });
      assert.notEqual(attempt.status, 0, kind);
      assert.deepEqual(readdirSync(result).sort(), ["command-0-stderr.log", "command-0-stdout.log", "workspace-exec-result.json"], kind);
      const fallback = JSON.parse(readFileSync(join(result, "workspace-exec-result.json"), "utf8"));
      assert.equal(fallback.ok, false, kind);
      assert.match(fallback.collectorError, /runner_result_/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("Runner result collection refuses to overwrite a pre-populated RESULT_DIR", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-result-destination-"));
  const sandbox = join(root, "sandbox");
  const result = join(root, "result");
  try {
    mkdirSync(sandbox);
    mkdirSync(result);
    writeFileSync(join(sandbox, "command-0-stdout.log"), "log");
    writeFileSync(join(result, "unexpected.txt"), "preserve");
    const attempt = spawnSync(process.execPath, [collector.pathname, sandbox, result, "1"], { encoding: "utf8" });
    assert.notEqual(attempt.status, 0);
    assert.match(attempt.stderr, /runner_result_destination_not_empty/);
    assert.deepEqual(readdirSync(result), ["unexpected.txt"]);
    assert.equal(readFileSync(join(result, "unexpected.txt"), "utf8"), "preserve");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Runner result collection preserves a terminal failure record when the sandbox produced no logs", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-result-empty-"));
  const sandbox = join(root, "sandbox");
  const result = join(root, "result");
  try {
    mkdirSync(sandbox);
    mkdirSync(result);
    writeFileSync(join(sandbox, "workspace-exec-result.json"), JSON.stringify({ results: [{ exitCode: 0 }] }));
    const attempt = spawnSync(process.execPath, [collector.pathname, sandbox, result, "1"], { encoding: "utf8" });
    assert.notEqual(attempt.status, 0);
    assert.deepEqual(readdirSync(result).sort(), ["command-0-stderr.log", "command-0-stdout.log", "workspace-exec-result.json"]);
    const fallback = JSON.parse(readFileSync(join(result, "workspace-exec-result.json"), "utf8"));
    assert.equal(fallback.exitCode, 1);
    assert.equal(fallback.collectorError, "runner_result_command_logs_missing");
    assert.match(fallback.stderr, /runner_result_command_logs_missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("Runner collection synthesizes stdout/stderr and preserves the shell exit code when metadata is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-result-metadata-missing-"));
  const sandbox = join(root, "sandbox");
  const result = join(root, "result");
  const stderr = join(root, "sandbox.stderr");
  try {
    mkdirSync(sandbox);
    mkdirSync(result);
    writeFileSync(stderr, "sudo: unable to execute sandbox process: Permission denied");
    const attempt = spawnSync(process.execPath, [collector.pathname, join(root, "missing"), result, "1", "127", stderr], { encoding: "utf8" });
    assert.notEqual(attempt.status, 0);
    const data = JSON.parse(readFileSync(join(result, "workspace-exec-result.json"), "utf8"));
    assert.equal(data.exitCode, 127);
    assert.match(data.stderr, /Permission denied/);
    assert.ok(readdirSync(result).includes("command-0-stdout.log"));
    assert.ok(readdirSync(result).includes("command-0-stderr.log"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
