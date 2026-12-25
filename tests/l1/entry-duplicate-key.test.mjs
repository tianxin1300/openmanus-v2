import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("deterministic task start passes canonicalThread only once", async () => {
  const entry = await readFile(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8");
  const callStart = entry.indexOf("return startTask(detTurn.instruction || message");
  assert.notEqual(callStart, -1, "deterministic task start call must exist");
  const callEnd = entry.indexOf("\n      });", callStart);
  assert.notEqual(callEnd, -1, "deterministic task start options must close");
  const options = entry.slice(callStart, callEnd);
  assert.equal((options.match(/\bconversationThread\s*:/g) || []).length, 1);
  assert.match(options, /conversationThread:\s*canonicalThread/);
});
