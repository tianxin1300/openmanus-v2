import test from "node:test";
import assert from "node:assert/strict";
import { hasWriteBatchIntent, parseExplicitExecIntent } from "../../src/orchestrator/explicit-exec-intent.mjs";
import { isValidBranchName, resolveWriteBranch } from "../../src/orchestrator/branch-fallback.mjs";
import { mcpCardWrites, rejectSickWriteCall } from "../../src/orchestrator/write-batch.mjs";
import { buildApprovalCard, resolveApprovalCard } from "../../src/orchestrator/approval-card.mjs";
import { buildFileWritePreviews } from "../../src/orchestrator/approval-binding.mjs";
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";

// 2026-12-28 08:44 retest: trigger variant missed the anchored template,
// the model fragmented into create_file with literal branch code/task-?,
// the card showed bare JSON, and execution failed non_main_branch_required.
test("trigger variants parse zero-model, incl. bare content", () => {
  for (const msg of [
    '执行 workspace_exec 写批：在任务分支创建文件 docs/exec-loop-probe-20261227.md，内容一行 "exec loop probe 2026-12-27"，然后 git status',
    "执行 workspace_exec 写批：在任务分支创建文件 docs/exec-loop-probe-20261227.md，内容一行 exec loop probe 2026-12-27，然后 git status",
    "执行 workspace_exec 写批：在任务分支创建文件 docs/a.md，内容一行 `hi there`，然后 git status",
  ]) {
    const parsed = parseExplicitExecIntent(msg);
    assert.deepEqual(parsed?.commands, ["git status"], msg);
    assert.equal(parsed?.fileWrites?.length, 1, msg);
    assert.ok(hasWriteBatchIntent(msg), msg);
  }
  assert.equal(hasWriteBatchIntent("帮我创建一个文件 docs/a.md"), true, "single-file create alone is one write batch (14:30 two-card retest)");
  assert.equal(hasWriteBatchIntent("新建一个 docs/b.md，内容 hi"), true);
  assert.equal(hasWriteBatchIntent("你好"), false);
});

test("placeholder branch names are invalid and never resolve as write branch", () => {
  for (const b of ["code/task-?", "code/task-*", "<branch>", "code/task-...", "a b", "-x", "a..b", ""]) {
    assert.equal(isValidBranchName(b), false, b);
  }
  assert.equal(isValidBranchName("code/task-abc123def456"), true);
  assert.equal(resolveWriteBranch({ boundBranch: "code/task-?", taskId: "chat-1234567890abcdef" }), "code/task-1234567890ab");
});

async function sickCall(args, intent) {
  const executedCalls = [], messages = [], events = [];
  const rejected = await rejectSickWriteCall({
    spec: { access: "write_gated" }, toolName: "create_file", callId: "tc-1",
    normalizedArgs: args, writeBatchIntent: intent, roundHasWriteIntent: false,
    executedCalls, messages, emitThreadEvents: async (_e, _t, evs) => events.push(...evs),
    env: {}, targetTask: { taskId: "chat-x" }, modelMs: 0,
  });
  return { rejected, executedCalls, messages, events };
}

test("placeholder branch and single-file fragmentation rejected before any card", async () => {
  const placeholder = await sickCall({ path: "docs/a.md", content: "hi", branch: "code/task-?" }, true);
  assert.equal(placeholder.rejected, true);
  assert.equal(placeholder.executedCalls[0].error, "placeholder_branch_rejected");
  assert.match(placeholder.messages[0].content, /workspace_exec/);

  const single = await sickCall({ path: "docs/a.md", content: "hi", branch: "code/task-abc123def456" }, true);
  assert.equal(single.rejected, true);
  assert.equal(single.executedCalls[0].error, "write_batch_regroup_required");

  const legit = await sickCall({ path: "docs/a.md", content: "hi", branch: "code/task-abc123def456" }, false);
  assert.equal(legit.rejected, false, "standalone create_file still cards normally");
});

test("create_file card shows path/preview/bytes/SHA-256, raw JSON folded", async () => {
  const args = { repo: "tianxin1300/openmanus-v2", path: "docs/a.md", content: "exec loop probe 2026-12-27", branch: "code/task-abc123def456" };
  const writes = mcpCardWrites(args);
  const card = buildApprovalCard({ toolName: "create_file", args, repo: args.repo, branch: args.branch, fileWrites: writes, fileWritePreviews: await buildFileWritePreviews(writes, {}) });
  assert.match(card.summary, /docs\/a\.md/);
  assert.match(card.detail, /文件 docs\/a\.md（\d+ 字节，内容指纹 SHA-256 [0-9a-f]{64}）/);
  assert.match(card.detail, /内容预览：\nexec loop probe 2026-12-27/);
  assert.ok(!card.detail.trimStart().startsWith("{"), "detail is not bare JSON");
  assert.ok(card.rawDetail.includes('"path"'), "raw JSON kept for folded section");
  assert.equal(card.fileWrites[0].path, "docs/a.md");
  const resolved = resolveApprovalCard(card, "approved");
  assert.equal(resolved.rawDetail, undefined);
  assert.equal(resolved.fileWrites[0].preview, undefined, "preview stripped after decision");
  assert.match(resolved.fileWrites[0].sha256, /^[0-9a-f]{64}$/);
});

test("non_main_branch_required humanizes with next step, no bare code", () => {
  const { humanMessage } = humanizeToolError("github_mcp_tool_error:non_main_branch_required");
  assert.match(humanMessage, /占位符/);
  assert.match(humanMessage, /服务端生成并自动创建/);
  assert.doesNotMatch(humanMessage, /重新发送整批|原始错误/);
});
