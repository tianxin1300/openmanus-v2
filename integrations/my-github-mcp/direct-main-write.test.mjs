import test from "node:test";
import assert from "node:assert/strict";
import { validateMainWrite, formatAuditCommitMessage, writeMainWithRecovery } from "./direct-main-write.mjs";

const sha = "a".repeat(40);
const next = "b".repeat(40);
const tree = "c".repeat(40);
const originalTree = "d".repeat(40);

test("validates a repository, signed actor and unique paths", () => {
  const result = validateMainWrite({ repo:"owner/repo", expectedSha:sha, actor:"operator:42",
    changes:[{path:"src/a.mjs",operation:"upsert",content:"ok"}] });
  assert.deepEqual(result.paths, ["src/a.mjs"]);
});

test("allows workflow source while keeping secret and credential paths protected", () => {
  const base = { repo:"owner/repo", expectedSha:sha, actor:"operator" };
  assert.deepEqual(validateMainWrite({...base, changes:[{path:".github/workflows/deploy.yml",operation:"upsert",content:"x"}]}).paths, [".github/workflows/deploy.yml"]);
  for (const path of [".github/workflows/secrets.yml", "integrations/my-github-mcp/credentials.json", "config/private-key.pem", ".env.production"]) {
    assert.throws(() => validateMainWrite({...base, changes:[{path,operation:"upsert",content:"x"}]}), /protected_path_denied/);
  }
});

test("rejects duplicate paths and malformed expected SHA", () => {
  const base = { repo:"owner/repo", expectedSha:sha, actor:"operator", changes:[{path:"a",operation:"delete"}] };
  assert.throws(() => validateMainWrite({...base, expectedSha:"bad"}), /expected_main_sha_invalid/);
  assert.throws(() => validateMainWrite({...base, changes:[{path:"a",operation:"delete"},{path:"a",operation:"delete"}]}), /duplicate_change_path/);
});

test("commit message contains deterministic structured audit fields", () => {
  const message = formatAuditCommitMessage({action:"recovery",actor:"operator",repo:"owner/repo",
    originalSha:sha,originalTree:sha,resultingTree:sha,paths:["z","a"],
    outcome:"restored_after_smoke_failure",recoveryOf:sha});
  assert.match(message, /SCHEMA=openmanus\\.direct-main-write\\.audit\\.v1/);
  assert.match(message, /RECOVERY_OF=/);
  assert.ok(message.includes("a,z"));
});

test("smoke failure creates a recovery commit whose parent is the failed commit", async () => {
  const refs = [sha, next, "e".repeat(40)];
  const commits = [];
  const github = {
    getRef: async () => ({sha:refs.shift() || next}),
    getCommit: async () => ({tree:{sha:originalTree}}),
    createBlob: async () => ({sha:tree}),
    createTree: async () => ({sha:next}),
    createCommit: async (_repo,message,treeSha,parents) => {
      const result = {sha: commits.length ? "f".repeat(40) : next, message, tree:treeSha, parents};
      commits.push(result);
      return result;
    },
    updateRef: async (_repo,_ref,newSha,expected) => ({sha:newSha,expected})
  };
  await assert.rejects(() => writeMainWithRecovery({github,repo:"owner/repo",expectedSha:sha,actor:"operator",
    changes:[{path:"src/a.mjs",operation:"upsert",content:"new"}],
    smoke:async () => { throw new Error("smoke_failed"); }}), /smoke_failed_recovered/);
  assert.equal(commits.length, 2);
  assert.deepEqual(commits[1].parents, [next]);
  assert.equal(commits[1].tree, originalTree);
  assert.match(commits[1].message, /RECOVERY_OF=/);
});