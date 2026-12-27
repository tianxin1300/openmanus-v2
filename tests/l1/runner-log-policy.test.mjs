import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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