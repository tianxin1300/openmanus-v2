import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("single agent loop entry has no fast-lane import or duplicate option keys", async () => {
  const entry = await readFile(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(entry, /fast-lane/);
  assert.match(entry, /enqueueChatTurn\(/); // task turns enqueue; the alarm advances the loop
  const startCall = entry.indexOf("const saved = await enqueueChatTurn({");
  assert.notEqual(startCall, -1, "single enqueue call must exist");
  const endCall = entry.indexOf("});", startCall);
  assert.notEqual(endCall, -1, "enqueue options must close");
  const options = entry.slice(startCall, endCall);
  assert.equal((options.match(/\bexisting:/g) || []).length, 1);
});
