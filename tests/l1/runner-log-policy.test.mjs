import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_LOG_FILE_BYTES,
  MAX_TOTAL_LOG_BYTES,
  appendBoundedLog,
  createLogBudget,
  redactLogText,
} from "../../scripts/runner-log-policy.mjs";

test("Runner log policy redacts credentials before persisting text", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-log-redact-"));
  try {
    const file = join(root, "stdout.log");
    const budget = createLogBudget();
    const result = appendBoundedLog(budget, file, "Authorization: Bearer bearer-secret api_key=private-key ghp_123456789012345678901234567890");
    assert.equal(result.ok, true);
    const persisted = readFileSync(file, "utf8");
    assert.doesNotMatch(persisted, /bearer-secret|private-key|ghp_123/);
    assert.match(persisted, /\\[REDACTED\\]/);
    assert.match(redactLogText("password=hidden"), /password=\\[REDACTED\\]/);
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
