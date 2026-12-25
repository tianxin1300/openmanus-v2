import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isTerminalStatus } from "../../frontend/js/progress.mjs";
import { buildStatusSummaryText } from "../../frontend/js/task-actions.mjs";
import { streamFinished } from "../../src/workflow/task-events.mjs";
import { buildPendingCiTimeoutUpdate, isPendingCiExpired, requestCiFollowUpSchedule, scheduleCiFollowUpAlarm } from "../../src/orchestrator/async-ci.mjs";

test("pending CI becomes a terminal timeout with a user-facing explanation after 15 minutes", () => {
  const startedAt = "2026-12-25T06:00:00.000Z";
  const task = { status: "AWAITING_APPROVAL", createdAt: startedAt, ci: { status: "pending", startedAt }, steps: [{ id: "server-verification", status: "in_progress", startedAt }], messages: [] };
  assert.equal(isPendingCiExpired(task, Date.parse(startedAt) + 899999), false);
  assert.equal(isPendingCiExpired(task, Date.parse(startedAt) + 900000), true);
  const timeout = buildPendingCiTimeoutUpdate(task, Date.parse(startedAt) + 900001);
  assert.equal(timeout.status, "TIMED_OUT");
  assert.equal(timeout.patch.ci.status, "completed");
  assert.equal(timeout.patch.ci.conclusion, "failure");
  assert.equal(timeout.patch.ci.timedOut, true);
  assert.equal(timeout.patch.steps[0].status, "failed");
  assert.match(timeout.patch.error, /超过 15 分钟/);
  assert.equal(timeout.patch.messages[0].metaType, "async_ci_timeout");
});

test("CI alarm scheduling errors are surfaced to the caller", async () => {
  await assert.rejects(() => scheduleCiFollowUpAlarm({ storage: {} }, { status: "AWAITING_APPROVAL", ci: { status: "pending" } }), /ci_alarm_storage_unavailable/);
  const alarms = [], expiredAt = Date.now() - 16 * 60 * 1000;
  await scheduleCiFollowUpAlarm({ storage: { setAlarm: async (at) => alarms.push(at) } }, { status: "AWAITING_APPROVAL", ci: { status: "pending", startedAt: new Date(expiredAt).toISOString() } });
  assert.equal(alarms.length, 1);
  assert.ok(alarms[0] <= Date.now() + 500);
  await assert.rejects(() => requestCiFollowUpSchedule({}, { userId: "u", repo: "o/r", taskId: "t" }), /ci_alarm_task_binding_unavailable/);
  const env = { TASKS: { idFromName: (key) => key, get: () => ({ fetch: async () => new Response("no", { status: 503 }) }) } };
  await assert.rejects(() => requestCiFollowUpSchedule(env, { userId: "u", repo: "o/r", taskId: "t" }), /ci_alarm_schedule_http_503/);
  const offline = { TASKS: { idFromName: (key) => key, get: () => ({ fetch: async () => { throw new Error("network_unavailable"); } }) } };
  await assert.rejects(() => requestCiFollowUpSchedule(offline, { userId: "u", repo: "o/r", taskId: "t" }), /ci_alarm_schedule_failed:network_unavailable/);
});

test("awaiting approval copy reflects pending, failed and exact-head successful CI", () => {
  const base = { status: "AWAITING_APPROVAL", headSha: "a".repeat(40), pr: { number: 79, url: "https://github.com/org/repo/pull/79" } };
  assert.match(buildStatusSummaryText({ ...base, ci: { status: "pending" } }), /CI 仍在检查当前提交/);
  assert.match(buildStatusSummaryText({ ...base, ci: { status: "completed", conclusion: "failure", headSha: base.headSha } }), /CI 未通过/);
  assert.match(buildStatusSummaryText({ ...base, ci: { status: "completed", conclusion: "success", headSha: "b".repeat(40) } }), /缺少匹配的成功证据/);
  assert.match(buildStatusSummaryText({ ...base, ci: { status: "completed", conclusion: "success", headSha: base.headSha } }), /CI 已通过当前提交的全部必需检查/);
});

test("task card stream stays open during awaiting-approval CI pending and repaints on stream events", async () => {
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
