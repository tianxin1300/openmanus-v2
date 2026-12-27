import test from "node:test";
import assert from "node:assert/strict";
import { completeStepTiming, computeTaskTimings } from "../../src/orchestrator/step-timing.mjs";
import { createTaskState, reduceTaskEvent } from "../../frontend/js/task-panel.mjs";

test("unmeasured task steps do not manufacture zero-millisecond durations", () => {
  const completed = completeStepTiming({ id: "model-step", title: "修改代码", status: "in_progress" }, {}, 1000);
  assert.equal(Object.hasOwn(completed, "durationMs"), false);
  const measured = completeStepTiming({ id: "model-step", title: "修改代码", status: "in_progress", startedAt: "1970-01-01T00:00:01.000Z" }, {}, 1000);
  assert.ok(measured.durationMs >= 1);
});

test("task timing summaries omit stale zero values and include only measured execution", () => {
  const timings = computeTaskTimings({
    createdAt: "1970-01-01T00:00:01.000Z",
    timings: { executeMs: 0, branchMs: 0, ciMs: 0, prMs: 0, totalMs: 0 },
    steps: [
      { id: "server-branch", source: "server", durationMs: 0 },
      { id: "code", source: "model", durationMs: 0, status: "completed" },
      { id: "chapter", source: "longdoc", durationMs: 23, status: "completed" },
    ],
  }, {}, 1000);
  assert.equal(Object.hasOwn(timings, "branchMs"), false);
  assert.equal(Object.hasOwn(timings, "ciMs"), false);
  assert.equal(Object.hasOwn(timings, "prMs"), false);
  assert.equal(timings.executeMs, 23);
  assert.ok(timings.totalMs >= 1);
});

test("step duration: startedAt keeps earliest, exec.finished duration outranks helper events without durationMs", () => {
  const state = createTaskState({ taskId: "t-dur", repo: "o/r", status: "RUNNING" });
  const at = (sec) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString();
  reduceTaskEvent(state, { seq: 1, type: "exec.started", at: at(10), data: { toolCallId: "c1", commands: ["npm test"] } });
  reduceTaskEvent(state, { seq: 2, type: "command.started", at: at(12), data: { toolCallId: "c1", index: 0, command: "npm test" } });
  let step = state.steps.find((item) => item.key === "cmd:c1:0");
  assert.equal(step.startedAt, Date.parse(at(10)), "later command.started must not shift startedAt");
  reduceTaskEvent(state, { seq: 3, type: "exec.finished", at: at(20), data: { toolCallId: "c1", status: "completed", durationMs: 9500 } });
  step = state.steps.find((item) => item.key === "cmd:c1:0");
  assert.equal(step.durationMs, 9500);
  // Helper command.finished carries no durationMs and arrives later: no erase, no recompute.
  reduceTaskEvent(state, { seq: 4, type: "command.finished", at: at(25), data: { toolCallId: "c1", index: 0, exitCode: 0 } });
  step = state.steps.find((item) => item.key === "cmd:c1:0");
  assert.equal(step.durationMs, 9500, "exec duration survives duration-less helper event");
  assert.equal(step.startedAt, Date.parse(at(10)));
  // Reverse order on another step: helper first (no duration), exec later wins.
  reduceTaskEvent(state, { seq: 5, type: "exec.started", at: at(30), data: { toolCallId: "c2", commands: ["ls"] } });
  reduceTaskEvent(state, { seq: 6, type: "command.finished", at: at(40), data: { toolCallId: "c2", index: 0, exitCode: 0 } });
  reduceTaskEvent(state, { seq: 7, type: "exec.finished", at: at(41), data: { toolCallId: "c2", status: "completed", durationMs: 8000 } });
  const step2 = state.steps.find((item) => item.key === "cmd:c2:0");
  assert.equal(step2.durationMs, 8000);
  assert.equal(step2.startedAt, Date.parse(at(30)));
});
