import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

test("Runner staging excludes secret paths at any depth, not only the repository root", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-stage-secrets-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q");
    git("config", "user.name", "Runner fixture");
    git("config", "user.email", "runner-fixture@example.invalid");
    writeFileSync(join(root, "tracked.txt"), "base\n");
    git("add", "tracked.txt");
    git("commit", "-qm", "base");

    // Root and nested copies of every excluded name, including case
    // variants. Plain root-only pathspecs (the old workflow reset list)
    // leaked every nested entry below into the runner commit.
    const secretPaths = [
      ".env", ".env.local", "sub/.env", "sub/deep/.env.production", "sub/.ENV",
      ".git-credentials", "sub/.git-credentials",
      ".npmrc", "sub/.npmrc",
      ".ssh/id_rsa", "sub/.ssh/config",
      ".aws/credentials", "sub/.aws/credentials",
      "id_rsa", "sub/id_rsa", "id_ed25519", "sub/deep/id_ed25519",
      "secrets.json", "sub/secrets.json",
      "key.pem", "sub/key.pem", "sub/UPPER.PEM",
      "cert.key", "sub/cert.key",
      "a/b/c.p12", "sub/bundle.pfx",
    ];
    const keepPaths = ["keep.txt", "sub/keep.txt", "env.example", "sub/env.example", "sub/key.pem.txt"];
    for (const path of [...secretPaths, ...keepPaths]) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      writeFileSync(join(root, path), "fixture\n");
    }
    writeFileSync(join(root, "tracked.txt"), "updated\n");

    execFileSync("bash", [stageScript.pathname], { cwd: root, encoding: "utf8" });
    const staged = git("diff", "--cached", "--name-only").trim().split("\n").filter(Boolean).sort();
    assert.deepEqual(staged, [...keepPaths, "tracked.txt"].sort());

    git("commit", "-qm", "runner update");
    const tree = git("ls-tree", "-r", "--name-only", "HEAD").trim().split("\n").filter(Boolean);
    for (const path of secretPaths) assert.ok(!tree.includes(path), "secret path committed: " + path);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Runner staging does not commit modifications to an already-tracked nested secret", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-stage-tracked-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q");
    git("config", "user.name", "Runner fixture");
    git("config", "user.email", "runner-fixture@example.invalid");
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", ".env"), "PLACEHOLDER=1\n");
    writeFileSync(join(root, "tracked.txt"), "base\n");
    git("add", "-A", "-f");
    git("commit", "-qm", "base");
    writeFileSync(join(root, "sub", ".env"), "REAL_SECRET=fixture\n");
    writeFileSync(join(root, "tracked.txt"), "updated\n");

    execFileSync("bash", [stageScript.pathname], { cwd: root, encoding: "utf8" });
    const staged = git("diff", "--cached", "--name-only").trim().split("\n").filter(Boolean);
    assert.deepEqual(staged, ["tracked.txt"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
