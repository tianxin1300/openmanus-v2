import assert from "node:assert/strict";
import { chmodSync, copyFileSync, execFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  MAX_LOG_FILE_BYTES,
  MAX_TOTAL_LOG_BYTES,
  appendBoundedLog,
  createLogBudget,
  redactLogText,
  sanitizeRunnerArtifacts,
} from "../../scripts/runner-log-policy.mjs";

test("workspace runner executes the shared log policy from the checked-out source under nobody", () => {
  const source = readFileSync(new URL("../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  const executor = readFileSync(new URL("../../scripts/runner-execute-sandbox.mjs", import.meta.url), "utf8");
  assert.match(executor, /from "\.\/runner-log-policy\.mjs"/);
  assert.match(executor, /appendBoundedLog/);
  assert.match(executor, /redactLogText/);
  assert.match(executor, /runner_task_branch_mismatch/);
  assert.match(source, /WORKSPACE_PARENT_PATHS=\(\)/);
  assert.match(source, /while \[\[ "\$WORKSPACE_PARENT" != "\/" \]\]/);
  assert.ok(source.includes('sudo chmod o+rx "$WORKSPACE_PARENT"'));
  assert.ok(source.includes('test -r "$WORKSPACE_DIR" && test -x "$WORKSPACE_DIR"'));
  assert.ok(source.includes('test -r "$WORKSPACE_DIR/.git/HEAD"'));
  assert.ok(source.includes('git -c safe.directory="$WORKSPACE_DIR" branch --show-current'));
  assert.ok(!source.includes('git -c safe.directory="$WORKSPACE_DIR" -C'));
  assert.ok(source.includes("trap restore_workspace_parent_modes EXIT"));
  assert.match(source, /GIT_CONFIG_KEY_0=safe\.directory/);
  assert.match(source, /cd "\$WORKSPACE_DIR"/);
});

test("nobody can stat, read, patch, test and return a task branch for commit", (t) => {
  if (process.env.CI !== "true") {
    t.skip("requires the GitHub Actions sudo runner");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "runner-nobody-integration-"));
  const repo = join(root, "repo");
  const scripts = join(repo, "scripts");
  const resultDir = join(root, "result");
  const patchPath = join(root, "patch.diff");
  const home = join(root, "home");
  const runnerUid = process.getuid();
  const runnerGid = process.getgid();
  let nobodyOwnsFiles = false;
  try {
    mkdirSync(repo);
    mkdirSync(scripts);
    mkdirSync(resultDir);
    mkdirSync(home);
    chmodSync(root, 0o755);
    copyFileSync(new URL("../../scripts/runner-execute-sandbox.mjs", import.meta.url), join(scripts, "runner-execute-sandbox.mjs"));
    copyFileSync(new URL("../../scripts/runner-log-policy.mjs", import.meta.url), join(scripts, "runner-log-policy.mjs"));
    writeFileSync(join(repo, "README.md"), "before\n");
    execFileSync("git", ["init", "-b", "code/runner-sandbox-test"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "runner-test"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "runner-test@example.invalid"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "runner sandbox fixture"], { cwd: repo });
    writeFileSync(patchPath, [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1 @@",
      "-before",
      "+after",
      ""
    ].join("\n"));
    execFileSync("sudo", ["chown", "-R", "nobody:nogroup", repo]);
    execFileSync("sudo", ["chown", "nobody:nogroup", resultDir, home, patchPath]);
    nobodyOwnsFiles = true;
    const env = [
      "PATH=/usr/bin:/bin",
      "HOME=" + home,
      "WORKSPACE_DIR=" + repo,
      "RUNNER_TEMP=" + resultDir,
      "TASK_ID=task-runner-nobody-test",
      "TOOL_CALL_ID=tc-runner-nobody-test",
      "TARGET_BRANCH=code/runner-sandbox-test",
      "TIMEOUT_SEC=60",
      "READ_ONLY=false",
      "PATCH_FILE=" + patchPath,
      "COMMANDS_JSON=" + JSON.stringify([
        { command: "git branch --show-current", binary: "git", args: ["branch", "--show-current"] },
        { command: "git diff --check", binary: "git", args: ["diff", "--check"] },
        { command: "cat README.md", binary: "cat", args: ["README.md"] }
      ]),
      "GIT_CONFIG_COUNT=1",
      "GIT_CONFIG_KEY_0=safe.directory",
      "GIT_CONFIG_VALUE_0=" + repo,
      "GIT_CONFIG_GLOBAL=/dev/null",
      "GIT_CONFIG_NOSYSTEM=1"
    ];
    const stat = execFileSync("sudo", ["-u", "nobody", "--", "/usr/bin/env", "-i", ...env, "/usr/bin/stat", "-c", "%a %U:%G", repo], {
      cwd: repo, encoding: "utf8"
    });
    assert.match(stat, /nobody:nogroup/);
    const execution = spawnSync("sudo", ["-u", "nobody", "--", "/usr/bin/env", "-i", ...env, process.execPath, join(scripts, "runner-execute-sandbox.mjs")], {
      cwd: repo, encoding: "utf8", timeout: 90000
    });
    assert.equal(execution.status, 0, execution.stderr || execution.stdout);
    execFileSync("sudo", ["chown", "-R", runnerUid + ":" + runnerGid, root]);
    nobodyOwnsFiles = false;
    const result = JSON.parse(readFileSync(join(resultDir, "workspace-exec-result.json"), "utf8"));
    assert.equal(result.ok, true);
    assert.equal(result.results.find((item) => item.command === "git branch --show-current")?.stdout.trim(), "code/runner-sandbox-test");
    assert.equal(result.results.find((item) => item.command === "cat README.md")?.stdout, "after\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "runner sandbox edit"], { cwd: repo });
    assert.equal(execFileSync("git", ["show", "HEAD:README.md"], { cwd: repo, encoding: "utf8" }), "after\n");
  } finally {
    if (nobodyOwnsFiles) execFileSync("sudo", ["chown", "-R", runnerUid + ":" + runnerGid, root]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("Runner log policy redacts credentials before persisting text", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-log-redact-"));
  try {
    const file = join(root, "stdout.log");
    const budget = createLogBudget();
    const result = appendBoundedLog(budget, file, "Authorization: Bearer bearer-secret api_key=private-key " + "gh" + "p_123456789012345678901234567890");
    assert.equal(result.ok, true);
    const persisted = readFileSync(file, "utf8");
    assert.doesNotMatch(persisted, /bearer-secret|private-key|ghp_123/);
    assert.match(persisted, /\[REDACTED\]/);
    assert.match(redactLogText("password=hidden"), /password=\[REDACTED\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("final artifact sanitization catches split secrets and sensitive JSON fields", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-log-final-sanitize-"));
  try {
    const budget = createLogBudget();
    const logPath = join(root, "command-0-stdout.log");
    appendBoundedLog(budget, logPath, "Authoriz");
    appendBoundedLog(budget, logPath, "ation: Bearer split-secret");
    writeFileSync(join(root, "workspace-exec-result.json"), JSON.stringify({
      nested: { api_key: "json-secret", output: "gh" + "p_123456789012345678901234567890" },
      stderr: "-----BEGIN " + "PRIVATE KEY" + "-----\\nprivate-material\\n-----END " + "PRIVATE KEY" + "-----",
    }));
    sanitizeRunnerArtifacts(root);
    const log = readFileSync(logPath, "utf8");
    const result = JSON.parse(readFileSync(join(root, "workspace-exec-result.json"), "utf8"));
    assert.doesNotMatch(log, /split-secret/);
    assert.equal(result.nested.api_key, "[REDACTED]");
    assert.doesNotMatch(result.nested.output, /ghp_123/);
    assert.doesNotMatch(result.stderr, /private-material/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Runner log policy fails closed at per-file and aggregate byte limits", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-log-bounds-"));
  try {
    const budget = createLogBudget();
    const chunk = "x".repeat(MAX_LOG_FILE_BYTES);
    const file = join(root, "command-0-stdout.log");
    assert.equal(appendBoundedLog(budget, file, chunk).ok, true);
    const overFile = appendBoundedLog(budget, file, "x");
    assert.equal(overFile.ok, false);
    assert.equal(overFile.error, "runner_log_size_limit_exceeded");
    assert.equal(budget.fileBytes.get(file), MAX_LOG_FILE_BYTES);

    for (let index = 1; index < 4; index++) {
      assert.equal(appendBoundedLog(budget, join(root, "command-" + index + "-stdout.log"), chunk).ok, true);
    }
    assert.equal(budget.totalBytes, MAX_TOTAL_LOG_BYTES);
    const overTotal = appendBoundedLog(budget, join(root, "command-4-stdout.log"), "x");
    assert.equal(overTotal.ok, false);
    assert.equal(budget.totalBytes, MAX_TOTAL_LOG_BYTES);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});