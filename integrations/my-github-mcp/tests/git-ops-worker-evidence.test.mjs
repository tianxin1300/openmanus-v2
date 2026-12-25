import test from "node:test";
import assert from "node:assert/strict";
import { verifyGitOpsArtifactWithRetry } from "../git-ops-worker-evidence.mjs";

const EXPECTED_HEAD = "b".repeat(40);
const OLD_HEAD = "a".repeat(40);

test("Worker evidence retry accepts a stale PR head once the sixth-budget poll sees the pushed head", async () => {
  let reads = 0;
  let sleeps = 0;
  const valid = await verifyGitOpsArtifactWithRetry({
    attempts: 6,
    delayMs: 1000,
    sleepImpl: async ms => { assert.equal(ms, 1000); sleeps++; },
    readEvidence: async () => {
      reads++;
      return {
        branchHead: EXPECTED_HEAD,
        prHead: reads < 3 ? OLD_HEAD : EXPECTED_HEAD,
        prOpen: true
      };
    },
    validate: evidence => evidence.branchHead === EXPECTED_HEAD &&
      evidence.prHead === EXPECTED_HEAD && evidence.prOpen
  });

  assert.equal(valid, true);
  assert.equal(reads, 3, "two stale PR reads must be retried before the matching read");
  assert.equal(sleeps, 2);
});

test("Worker evidence retry fails closed after exactly six persistently mismatched reads", async () => {
  let reads = 0;
  let sleeps = 0;
  const valid = await verifyGitOpsArtifactWithRetry({
    attempts: 6,
    delayMs: 1000,
    sleepImpl: async ms => { assert.equal(ms, 1000); sleeps++; },
    readEvidence: async () => {
      reads++;
      return { branchHead: EXPECTED_HEAD, prHead: OLD_HEAD, prOpen: true };
    },
    validate: evidence => evidence.branchHead === EXPECTED_HEAD &&
      evidence.prHead === EXPECTED_HEAD && evidence.prOpen
  });

  assert.equal(valid, false);
  assert.equal(reads, 6, "the Worker must consume all six independent reads");
  assert.equal(sleeps, 5, "no sleep is needed after the sixth and final read");
});
