import test from "node:test";
import assert from "node:assert/strict";
import { buildStatusSummaryText, buildStopReportText, runTaskCancel } from "../../frontend/js/task-actions.mjs";

test("cancellation summary names completed work, current chapter, elapsed time and retained files", () => {
  const summary = buildStatusSummaryText({
    status: "CANCELLED",
    branch: "code/longdoc-intent-flow",
    createdAt: new Date(Date.now() - 203000).toISOString(),
    steps: [
      { title: "创建工作分支", status: "completed" },
      { title: "第 1 章：背景与问题", status: "completed" },
      { title: "第 2 章：总体方案", status: "completed" },
      { title: "第 3 章：失败重试设计", status: "in_progress" },
    ],
    diff: [{ path: "docs/聚合体V2任务调度架构.md" }],
    longDocState: {
      path: "docs/聚合体V2任务调度架构.md", writtenToBranch: true,
      completedChapters: [{}, {}], chaptersEvidence: [{ actualChars: 2400 }, { actualChars: 2600 }],
    },
  });
  assert.match(summary, /已完成 3 项/);
  assert.match(summary, /第 3 章/);
  assert.match(summary, /2 章/);
  assert.match(summary, /5000 字/);
  assert.match(summary, /docs\/聚合体V2任务调度架构\.md/);
  assert.match(summary, /保留在分支/);
  assert.match(summary, /下一步可从第 3 章继续/);
  assert.match(summary, /203 秒/);
  assert.doesNotMatch(summary, /已发送取消请求|任务已取消。/);
});


test("stop report text states voided approvals, runner termination and residual count", () => {
  const clean = buildStopReportText({ voidedApprovals: 1, runnerRunId: 42, runnerCancelled: true, residualProcesses: 0 });
  assert.match(clean, /已作废待批卡 1 张/);
  assert.match(clean, /Runner 已终止/);
  assert.match(clean, /残留进程 0 个，无残留/);
  const dirty = buildStopReportText({ voidedApprovals: 0, runnerRunId: 42, runnerCancelled: false, residualProcesses: 3 });
  assert.match(dirty, /Runner 未能确认终止/);
  assert.match(dirty, /残留进程 3 个，未能全部停净/);
  assert.equal(buildStopReportText(null), "");
  assert.equal(buildStopReportText({}), "");
});

test("cancel summary carries stopReport from task readback and from cancel response", async () => {
  const btn = { disabled: false };
  globalThis.document = { querySelector: () => btn };
  const messages = [];
  const addMessage = (role, text) => messages.push(text);
  const paint = () => {};
  await runTaskCancel({
    api: {
      cancel: async () => ({ status: "CANCELLED", voidedApprovals: 1, runnerRunId: 7, runnerCancelled: true, residualProcesses: 0 }),
      task: async () => ({ status: "CANCELLED", steps: [], diff: [] }),
    },
    task: { taskId: "t1", repo: "tianxin1300/openmanus-v2" }, addMessage, paint,
  });
  assert.match(messages.at(-1), /残留进程 0 个，无残留/);
  await runTaskCancel({
    api: {
      cancel: async () => ({ status: "CANCELLED" }),
      task: async () => ({ status: "CANCELLED", steps: [], diff: [], stopReport: { voidedApprovals: 0, runnerRunId: null, runnerCancelled: false, residualProcesses: 2 } }),
    },
    task: { taskId: "t2", repo: "tianxin1300/openmanus-v2" }, addMessage, paint,
  });
  assert.match(messages.at(-1), /残留进程 2 个，未能全部停净/);
  await runTaskCancel({
    api: {
      cancel: async () => ({ status: "CANCELLED" }),
      task: async () => ({ status: "CANCELLED", steps: [], diff: [] }),
    },
    task: { taskId: "t3", repo: "tianxin1300/openmanus-v2" }, addMessage, paint,
  });
  assert.match(messages.at(-1), /停止报告未返回，残留进程数未知/);
});
