// Approval async + single timing truth + terminal settle (2026-12-28
// 16:19 retest: 46s synchronous approval, zombie summary row, dual
// timer definitions, pending copy in the final body).
import test from "node:test";
import assert from "node:assert/strict";
import { newTurnTiming, parkTurnTiming, decideTurnTiming, finishTurnTiming, flatTimingFields } from "../../src/orchestrator/turn-timing.mjs";
import { buildWriteReport, buildFailureReport, rejectionReply } from "../../src/orchestrator/write-report.mjs";
import { createTaskState, reduceTaskEvent, applyTaskSummary, formatWorkSummaryText } from "../../frontend/js/task-panel.mjs";
import { resolvedApprovalText, resolvedApprovalLinesFromEvents } from "../../frontend/js/approval-card.mjs";

test("server timing: enqueue -> park -> decision -> finish excludes the wait", () => {
  const turn = { timing: newTurnTiming(1000) };
  turn.timing = parkTurnTiming(turn, 11000); // 10s work, then wait
  turn.timing = decideTurnTiming(turn, 71000); // 60s wait excluded
  turn.timing = finishTurnTiming(turn, 76000); // +5s approved execution
  assert.equal(turn.timing.startedAtMs, 1000);
  assert.equal(turn.timing.activeMs, 15000);
  assert.equal(turn.timing.awaitingMs, 60000);
  assert.equal(turn.timing.finishedAtMs, 76000);
  assert.equal(turn.timing.workDurationMs, 15000);
  const flat = flatTimingFields(turn, 76000);
  assert.equal(flat.serverWorkDurationMs, 15000);
  assert.equal(flat.timingAwaitingMs, 60000);
});

test("terminal settle clears stage, finishedAt never rewinds, no zombie row", () => {
  const state = createTaskState({ taskId: "chat-z", repo: "o/r", turnId: "t1" });
  reduceTaskEvent(state, { seq: 1, type: "turn.stage", at: new Date(1000).toISOString(), data: { stage: "model_generating", label: "模型生成中", timingStartedAtMs: 1000, timingActiveMs: 0 } });
  reduceTaskEvent(state, { seq: 2, type: "chat.turn.finished", at: new Date(61000).toISOString(), data: { state: "done", turnId: "t1", serverWorkDurationMs: 60000, timingActiveMs: 60000, timingAwaitingMs: 0, timingStartedAtMs: 1000, timingFinishedAtMs: 61000 } });
  assert.equal(state.stage, null);
  assert.equal(formatWorkSummaryText(state, 999000).label, "工作了1分0秒");
  const finishedAt = state.finishedAt;
  applyTaskSummary(state, { status: "RUNNING", chatTurn: { state: "executing" }, updatedAt: new Date(2000).toISOString() });
  assert.equal(state.chatTurnState, "done", "stale snapshot cannot resurrect a terminal row");
  assert.equal(state.finishedAt, finishedAt);
});

test("resolved summary line carries file + action, live and replay identical", () => {
  const data = { decision: "approved", filePaths: ["docs/retest-1228-delay2.md"], action: "新建文件", branch: "code/task-x", commands: ["git status"] };
  assert.equal(resolvedApprovalText(data), "已批准 · 新建文件 docs/retest-1228-delay2.md");
  const lines = resolvedApprovalLinesFromEvents([{ seq: 1, type: "tool.approval.resolved", data: { actionId: "pa-1", turnId: "t1", ...data } }]);
  assert.equal(lines[0].text, "已批准 · 新建文件 docs/retest-1228-delay2.md");
});

test("human bodies carry no engineering terms", () => {
  const banned = ["git status", "git commit", "回读", "折叠摘要", "同批命令", "条命令", "SHA-256", "workspace_exec", "patch_blob_sha"];
  const bodies = [
    buildWriteReport({ branch: "code/task-x", files: ["docs/a.md"], commitSha: "a".repeat(40), readback: { verified: true } }),
    buildFailureReport({ what: "这次没有执行。", repoChanged: false, next: "再发一次。" }),
    rejectionReply(),
  ];
  for (const body of bodies) for (const term of banned) assert.ok(!body.includes(term), term + " in: " + body);
  assert.match(bodies[0], /文件：`docs\/a\.md`/);
  assert.match(bodies[0], /检查：我重新打开确认过/);
  assert.match(bodies[1], /仓库有没有被改动：仓库没有被改动/);
  assert.match(bodies[1], /下一步怎么办/);
});
