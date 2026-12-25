import test from "node:test";
import assert from "node:assert/strict";
import { completeStepTiming, computeTaskTimings } from "../../src/orchestrator/step-timing.mjs";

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
