import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const verifier = new URL("../../scripts/runner-verify-patch-blob.sh", import.meta.url);

test("Runner patch verifier accepts the matching Git blob SHA and makes input read-only", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-patch-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    const file = join(root, "patch.diff");
    const content = "diff --git a/a.txt b/a.txt\n";
    writeFileSync(file, content);
    const sha = execFileSync("git", ["hash-object", file], { cwd: root, encoding: "utf8" }).trim();
    execFileSync("bash", [verifier.pathname], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PATCH_FILE: file, PATCH_BLOB_SHA: sha, PATCH_EXPECTED_SIZE: String(Buffer.byteLength(content)) },
    });
    assert.equal(statSync(file).mode & 0o222, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("git apply --check rejects a patch that escapes the checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-patch-path-"));
  const repo = join(root, "repo");
  try {
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Runner fixture"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "runner-fixture@example.invalid"], { cwd: repo });
    writeFileSync(join(repo, "tracked.txt"), "base\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
    const malicious = [
      "diff --git a/../outside.txt b/../outside.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/../outside.txt",
      "@@ -0,0 +1 @@",
      "+escaped",
      "",
    ].join("\n");
    const patch = join(root, "malicious.diff");
    writeFileSync(patch, malicious);
    const result = spawnSync("git", ["apply", "--check", patch], { cwd: repo, encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /applied successfully/);
    const apply = spawnSync("git", ["apply", patch], { cwd: repo, encoding: "utf8" });
    assert.notEqual(apply.status, 0);
    assert.equal(existsSync(join(root, "outside.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Runner patch verifier fails closed on a mismatched SHA and an oversized patch", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-patch-negative-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    const file = join(root, "patch.diff");
    writeFileSync(file, "patch");
    const mismatch = spawnSync("bash", [verifier.pathname], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PATCH_FILE: file, PATCH_BLOB_SHA: "0".repeat(40), PATCH_EXPECTED_SIZE: "5" },
    });
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stdout + mismatch.stderr, /patch_blob_sha_mismatch/);
    const malformed = spawnSync("bash", [verifier.pathname], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PATCH_FILE: file, PATCH_BLOB_SHA: "bad-sha", PATCH_EXPECTED_SIZE: "5" },
    });
    assert.notEqual(malformed.status, 0);
    assert.match(malformed.stdout + malformed.stderr, /invalid_patch_blob_sha/);

    writeFileSync(file, Buffer.alloc(20 * 1024 * 1024 + 1, 0x61));
    const oversized = spawnSync("bash", [verifier.pathname], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PATCH_FILE: file, PATCH_BLOB_SHA: "a".repeat(40), PATCH_EXPECTED_SIZE: String(20 * 1024 * 1024 + 1) },
    });
    assert.notEqual(oversized.status, 0);
    assert.match(oversized.stdout + oversized.stderr, /patch_blob_size_out_of_range/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});