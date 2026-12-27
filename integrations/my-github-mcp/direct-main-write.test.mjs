import test from "node:test";
import assert from "node:assert/strict";
import { validateMainWrite, formatAuditCommitMessage } from "./direct-main-write.mjs";

const sha = "a".repeat(40);

test("validates an allowlisted-shape repository, actor and unique paths", () => {
  const result = validateMainWrite({ repo:"owner/repo", expectedSha:sha, actor:"operator:42",
    changes:[{path:"src/a.mjs",operation:"upsert",content:"ok"}] });
  assert.deepEqual(result.paths, ["src/a.mjs"]);
});

test("rejects protected paths, duplicates and malformed expected SHA", () => {
  const base = { repo:"owner/repo", expectedSha:sha, actor:"operator",
    changes:[{path:".github/workflows/deploy.yml",operation:"upsert",content:"x"}] };
  assert.throws(() => validateMainWrite(base), /protected_path_denied/);
  assert.throws(() => validateMainWrite({...base, expectedSha:"bad", changes:[{path:"a",operation:"delete"}]}), /expected_main_sha_invalid/);
  assert.throws(() => validateMainWrite({...base, changes:[{path:"a",operation:"delete"},{path:"a",operation:"delete"}]}), /duplicate_change_path/);
});

test("commit message contains deterministic structured audit fields", () => {
  const message = formatAuditCommitMessage({action:"recovery",actor:"operator",repo:"owner/repo",
    originalSha:sha,originalTree:sha,resultingTree:sha,paths:["z","a"],
    outcome:"restored_after_smoke_failure",recoveryOf:sha});
  assert.match(message, /SCHEMA=openmanus\.direct-main-write\.audit\.v1/);
  assert.match(message, /RECOVERY_OF=/);
  assert.ok(message.indexOf("a,z") > -1);
});
