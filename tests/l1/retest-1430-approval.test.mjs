import test from "node:test";
import assert from "node:assert/strict";
import { classifyWorkspaceCommand, commandPolicyHumanMessage } from "../../src/workspace/command-policy.mjs";
import { hasWriteBatchIntent } from "../../src/orchestrator/explicit-exec-intent.mjs";
import { createChatTurnWaiter } from "../../frontend/js/api.mjs";
import { formatWorkSummaryText } from "../../frontend/js/summary-format.mjs";
import { resolvedApprovalLinesFromEvents, resolvedApprovalText } from "../../frontend/js/approval-card.mjs";

test("git branch writes are hard-rejected pre-card; read-only branch queries pass", () => {
  for (const cmd of ["git checkout -b code/task-9f3594d7a2a9", "git switch -c x", "git branch foo", "git branch -d foo", "git branch -m a b"]) {
    const r = classifyWorkspaceCommand(cmd);
    assert.equal(r.ok, false, cmd);
    assert.equal(r.reason, "git_branch_write_blocked", cmd);
    assert.match(commandPolicyHumanMessage(r.reason, cmd), /分支由服务端生成/);
  }
  assert.equal(classifyWorkspaceCommand("git branch --show-current").readOnly, true);
  assert.equal(classifyWorkspaceCommand("git status").readOnly, true);
});

test("single-file create alone is one write batch", () => {
  assert.equal(hasWriteBatchIntent("帮我创建一个文件 docs/a.md，内容 hi"), true);
  assert.equal(hasWriteBatchIntent("新建一个 docs/b.md"), true);
  assert.equal(hasWriteBatchIntent("读一下 docs/a.md"), false);
});

test("approval waiter ignores the replayed awaiting finished, settles on the real terminal", async () => {
  const sources = [];
  class FakeES {
    constructor(url) { this.url = url; this.listeners = {}; sources.push(this); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    close() {}
    emit(event) { this.listeners.task({ data: JSON.stringify(event) }); }
  }
  const notBeforeMs = Date.now();
  const waiter = createChatTurnWaiter({
    repo: "o/r", threadId: "chat-x", turnId: "t1", afterSeq: 5, notBeforeMs,
    EventSourceImpl: FakeES, pollMs: 5,
    fetchTask: async () => ({ taskId: "chat-x", chatTurn: { turnId: "t1", state: "executing", updatedAt: new Date().toISOString() } }),
  });
  waiter.open();
  assert.match(sources[0].url, /after=5/);
  const waiting = waiter.wait({ threadId: "chat-x", taskId: "chat-x", turnId: "t1" });
  // Replayed park from before the decision: must not settle.
  sources[0].emit({ seq: 5, type: "chat.turn.finished", at: new Date(notBeforeMs - 60000).toISOString(), data: { turnId: "t1", state: "awaiting_approval", reply: "old" } });
  for (const seq of [6, 7, 8]) sources[0].emit({ seq, type: "turn.stage", at: new Date().toISOString(), data: { turnId: "t1", stage: "executing" } });
  sources[0].emit({ seq: 9, type: "chat.turn.finished", at: new Date().toISOString(), data: { turnId: "t1", state: "done", reply: "final" } });
  const result = await waiting;
  assert.equal(result.reply, "final");
  waiter.close();
});

test("summary state is mutually exclusive: executing never reads waiting", () => {
  const t0 = 1_000_000;
  const info = formatWorkSummaryText({ turnStartedAt: t0, steps: [{ status: "in_progress", title: "workspace_exec", startedAt: t0 }], chatTurnState: "executing", awaitingSinceMs: t0 + 1000, timerPausedMs: 0 }, t0 + 6000);
  assert.match(info.label, /^正在工作/);
  assert.doesNotMatch(info.label, /等待批准|workspace_exec/);
});

test("resolved lines are seq-ordered and human-labelled", () => {
  const lines = resolvedApprovalLinesFromEvents([
    { seq: 7, type: "tool.approval.resolved", data: { actionId: "b", decision: "approved", tool: "create_file", turnId: "t1" } },
    { seq: 3, type: "tool.approval.resolved", data: { actionId: "a", decision: "approved", tool: "batch_patch", turnId: "t1" } },
  ]);
  assert.deepEqual(lines.map((l) => l.seq), [3, 7]);
  assert.match(lines[0].text, /批量修改文件/);
  assert.match(lines[1].text, /创建文件/);
  assert.doesNotMatch(resolvedApprovalText({ decision: "approved", tool: "batch_patch" }), /batch_patch/);
});
