import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isTerminalStatus } from "../../frontend/js/progress.mjs";

test("task card keeps polling during awaiting-approval CI pending and paints terminal CI state", async () => {
  const source = await readFile(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");
  const paintIndex = source.indexOf("paint(task, { notify: true })");
  const stopIndex = source.indexOf('task.ci?.status !== "pending"', paintIndex);
  assert.equal(isTerminalStatus("AWAITING_APPROVAL"), true);
  assert.ok(paintIndex >= 0);
  assert.ok(stopIndex > paintIndex, "the card is refreshed before terminal-state polling is stopped");
  assert.match(source.slice(paintIndex, stopIndex), /isTerminalStatus\(task.status\)/);
  assert.match(source.slice(paintIndex, stopIndex), /task.deployStatus !== "pending"/);
  assert.ok(source.slice(paintIndex, stopIndex).includes("task.ci?.status !== \"pending\""));
});
