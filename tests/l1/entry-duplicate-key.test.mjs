import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("single agent loop entry has no fast-lane import or duplicate option keys", async () => {
  const entry = await readFile(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(entry, /fast-lane/);
  assert.match(entry, /runChatToolLoop\(/);
  const startCall = entry.indexOf("return runChatToolLoop({");
  assert.notEqual(startCall, -1, "single agent loop call must exist");
  const endCall = entry.indexOf("\n    });", startCall);
  assert.notEqual(endCall, -1, "single agent loop options must close");
  const options = entry.slice(startCall, endCall);
  assert.equal((options.match(/\bcanonicalThread\b/g) || []).length, 1);
});
