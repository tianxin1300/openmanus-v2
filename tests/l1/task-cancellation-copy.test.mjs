import test from "node:test";
import assert from "node:assert/strict";
import { buildStatusSummaryText } from "../../frontend/js/task-actions.mjs";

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
