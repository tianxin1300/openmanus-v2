import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isTerminalStatus } from "../../frontend/js/progress.mjs";
import { buildStatusSummaryText } from "../../frontend/js/task-actions.mjs";
import { buildPendingCiTimeoutUpdate, isPendingCiExpired } from "../../src/orchestrator/async-ci.mjs";

test("awaiting approval copy reflects pending, failed and exact-head successful CI", () => {
  const base = { status: "AWAITING_APPROVAL", headSha: "a".repeat(40), pr: { number: 79, url: "https://github.com/org/repo/pull/79" } };
  assert.match(buildStatusSummaryText({ ...base, ci: { status: "pending" } }), /CI 仍在检查当前提交/);
  assert.match(buildStatusSummaryText({ ...base, ci: { status: "completed", conclusion: "failure", headSha: base.headSha } }), /CI 未通过/);
  assert.match(buildStatusSummaryText({ ...base, ci: { status: "completed", conclusion: "success", headSha: "b".repeat(40) } }), /缺少匹配的成功证据/);
  assert.match(buildStatusSummaryText({ ...base, ci: { status: "completed", conclusion: "success", headSha: base.headSha } }), /CI 已通过当前提交的全部必需检查/);
});

test("task card keeps polling during awaiting-approval CI pending and paints terminal CI state", async () => {
  const source = await readFile(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");
  const progress = await readFile(new URL("../../frontend/js/progress.mjs", import.meta.url), "utf8");
  const paintIndex = source.indexOf("paint(task, { notify: true })");
  const ciPendingIndex = source.indexOf('task.ci?.status !== "pending"', paintIndex);
  assert.equal(isTerminalStatus("AWAITING_APPROVAL"), true);
  assert.ok(paintIndex >= 0);
  const stopIndex = ciPendingIndex + 'task.ci?.status !== "pending"'.length;
  assert.ok(ciPendingIndex > paintIndex, "CI pending participates in the poll stop condition");
  assert.ok(stopIndex > paintIndex, "the card is refreshed before terminal-state polling is stopped");
  assert.match(source.slice(paintIndex, stopIndex), /isTerminalStatus\(task.status\)/);
  assert.match(source.slice(paintIndex, stopIndex), /task.deployStatus !== "pending"/);
  assert.ok(source.slice(paintIndex, stopIndex).includes('task.ci?.status !== "pending"'));
  assert.match(progress, /approve\.disabled = awaiting && !ciReady/);
  assert.match(progress, /setVisible\(approve, awaiting && !approved && ciReady\)/);
});
