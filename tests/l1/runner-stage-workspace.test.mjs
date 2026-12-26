import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const stageScript = new URL("../../scripts/runner-stage-workspace.sh", import.meta.url);

test("Runner staging removes .runner-input before creating a commit", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-stage-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q");
    git("config", "user.name", "Runner fixture");
    git("config", "user.email", "runner-fixture@example.invalid");
    writeFileSync(join(root, "tracked.txt"), "base\n");
    git("add", "tracked.txt");
    git("commit", "-qm", "base");
    writeFileSync(join(root, "tracked.txt"), "updated\n");
    mkdirSync(join(root, ".runner-input"), { recursive: true });
    writeFileSync(join(root, ".runner-input", "patch.diff"), "secret patch fixture");
    execFileSync("bash", [stageScript.pathname], { cwd: root, encoding: "utf8" });
    const staged = git("diff", "--cached", "--name-only").trim().split("\n").filter(Boolean);
    assert.deepEqual(staged, ["tracked.txt"]);
    git("commit", "-qm", "runner update");
    const tree = git("ls-tree", "-r", "--name-only", "HEAD");
    assert.match(tree, /tracked\.txt/);
    assert.doesNotMatch(tree, /\.runner-input/);
    assert.equal(readFileSync(join(root, "tracked.txt"), "utf8"), "updated\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
