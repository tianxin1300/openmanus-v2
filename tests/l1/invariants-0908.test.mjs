import test from "node:test";
import assert from "node:assert/strict";
import { parseExplicitExecIntent, parseCommandFileWrite, validateModelFileWrites, hasWriteBatchIntent } from "../../src/orchestrator/explicit-exec-intent.mjs";
import { extractEchoFileWrites } from "../../src/orchestrator/write-batch.mjs";
import { buildNewFilePatch } from "../../src/orchestrator/explicit-write-batch.mjs";
import { taskBudget, budgetExceeded, budgetExceededReply, TURN_STAGE_LABELS } from "../../src/orchestrator/task-budget.mjs";
import { humanizeTransportError } from "../../frontend/js/api.mjs";
import { buildTerminalToolSpec } from "../../src/tools/mcp-catalog.mjs";

// 2026-12-28 09:08 retest: trigger sentence in an old conversation
// missed the template, the model detoured redirection -> python,
// provider rotation burned 74s, client canceled, UI showed bare
// "Load failed" with no card/branch/SHA/human reason.
test("铁律二 trigger with reporting tail parses zero-model in any conversation", () => {
  for (const msg of [
    "执行 workspace_exec 写批：在任务分支创建文件 docs/exec-loop-probe-20261227.md，内容一行 exec loop probe 2026-12-27，然后 git status，回报分支和SHA",
    "执行 workspace_exec 写批：在任务分支创建文件 docs/a.md，内容一行 \"hi\"，然后 git status，批准后回报实际分支与 SHA",
  ]) {
    const parsed = parseExplicitExecIntent(msg);
    assert.deepEqual(parsed?.commands, ["git status"], msg);
    assert.equal(parsed?.fileWrites?.length, 1, msg);
  }
});

test("铁律二 command-layer file writes converge to fileWrites, git status kept", () => {
  for (const cmd of [
    "echo \"hi\" > docs/a.md",
    "printf \"hi\\n\" > docs/a.md",
    "cat > docs/a.md <<EOF\nhi\nEOF",
    "tee docs/a.md <<< \"hi\"",
    "python3 -c \"open('docs/a.md','w').write('hi')\"",
    "python -c 'from pathlib import Path; Path(\"docs/a.md\").write_text(\"hi\")'",
    "node -e \"require('fs').writeFileSync('docs/a.md','hi')\"",
  ]) {
    assert.deepEqual(parseCommandFileWrite(cmd), { path: "docs/a.md", content: "hi" }, cmd);
  }
  const extracted = extractEchoFileWrites(
    ["mkdir -p docs", "python3 -c \"open('docs/a.md','w').write('hi')\"", "git status"], null, parseCommandFileWrite);
  assert.deepEqual(extracted.cmds, ["mkdir -p docs", "git status"]);
  assert.deepEqual(extracted.fileWrites, [{ path: "docs/a.md", content: "hi" }]);
  assert.equal(parseCommandFileWrite("python3 -c \"import os; os.system('ls')\""), null);
});

test("铁律一/二 model fileWrites validated server-side, branch not expressible", () => {
  assert.deepEqual(validateModelFileWrites([{ path: "docs/a.md", content: "l1\nl2" }]),
    [{ path: "docs/a.md", content: "l1\nl2" }]);
  assert.equal(validateModelFileWrites([{ path: "../a.md", content: "x" }]), null);
  assert.equal(validateModelFileWrites([{ path: "docs/a.md", content: "x", branch: "code/task-?" }]), null);
  assert.equal(validateModelFileWrites([{ path: ".git/config", content: "x" }]), null);
  const spec = buildTerminalToolSpec();
  assert.ok(spec.inputSchema.properties.fileWrites, "schema exposes fileWrites");
  assert.equal(spec.inputSchema.properties.branch, undefined, "schema has no branch");
  assert.match(buildNewFilePatch([{ path: "docs/a.md", content: "l1\nl2" }]), /@@ -0,0 \+2 @@\n\+l1\n\+l2/);
  assert.ok(hasWriteBatchIntent("在老对话里继续：新建文件 docs/a.md，内容是 hi，然后执行 git status"));
});

test("铁律四/七 transport failures humanized with classification and retry step", () => {
  const loadFailed = humanizeTransportError(new TypeError("Load failed"));
  assert.doesNotMatch(loadFailed.message, /Load failed/);
  assert.match(loadFailed.message, /网络分类/);
  assert.match(loadFailed.message, /重试/);
  assert.equal(loadFailed.code, "transport_network_failed");
  assert.equal(loadFailed.retryable, true);
  const timeout = humanizeTransportError(Object.assign(new Error("The operation timed out"), { name: "TimeoutError" }));
  assert.match(timeout.message, /超时分类/);
  assert.equal(timeout.code, "transport_timeout");
});

test("铁律四/七 task budget bounded with stage labels and human failure", () => {
  assert.deepEqual(taskBudget({}), { maxRounds: 12, maxDurationMs: 900000, maxToolCalls: 40 });
  assert.equal(taskBudget({ CHAT_TURN_MAX_ROUNDS: "0" }).maxRounds, 12, "invalid falls back");
  assert.deepEqual(Object.values(TURN_STAGE_LABELS), ["模型生成中", "校验中", "等待批准"]);
  const check = budgetExceeded(
    { round: 12, executedCalls: [], budgetActiveMs: 0, budgetSegmentStartedAt: null, steps: [{}, {}] },
    taskBudget({}));
  const reply = budgetExceededReply(check);
  assert.match(reply, /模型轮次已达上限/);
  assert.match(reply, /已完成 2 步/);
  assert.match(reply, /从失败步重试/);
});
