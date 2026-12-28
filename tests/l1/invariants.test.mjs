import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isValidBranchName, resolveWriteBranch } from "../../src/orchestrator/branch-fallback.mjs";
import { hasWriteBatchIntent, parseExplicitExecIntent, SINGLE_FILE_WRITE_TOOLS } from "../../src/orchestrator/explicit-exec-intent.mjs";
import { buildApprovalBinding, verifyApprovalBinding, batchTouchesInstructionFiles } from "../../src/orchestrator/approval-binding.mjs";
import { buildApprovalCard } from "../../src/orchestrator/approval-card.mjs";
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";
import { TASK_PRIORITY_MODELS, isTaskLikeMessage } from "../../src/providers/index.mjs";
import { runChatToolLoop } from "../../src/orchestrator/tool-loop.mjs";

// One automated check per invariant in docs/INVARIANTS.md. Deeper
// end-to-end coverage lives in the named sibling suites; these pin the
// invariant itself so a regression names the rule it broke.

test("铁律一 服务端事实：占位符分支拦截，写分支服务端生成", () => {
  assert.equal(isValidBranchName("code/task-?"), false);
  assert.equal(isValidBranchName("code/task-*"), false);
  assert.equal(resolveWriteBranch({ boundBranch: "code/task-?", taskId: "chat-abcdef1234567890" }), "code/task-abcdef123456");
});

test("铁律二 写操作一条路：写批意图识别，单文件工具集合固定", () => {
  assert.ok(hasWriteBatchIntent("执行 workspace_exec 写批：创建文件 docs/a.md，内容一行 hi，然后 git status"));
  for (const t of ["create_file", "update_file", "patch_file", "delete_file", "move_file", "batch_patch"]) {
    assert.ok(SINGLE_FILE_WRITE_TOOLS.has(t), t);
  }
  assert.deepEqual(parseExplicitExecIntent("创建文件 docs/a.md，内容一行 hi，然后 git status")?.commands, ["git status"]);
});

test("铁律三 审批批内容：绑定哈希漂移整批拒绝，指令文件必出卡", async () => {
  const binding = await buildApprovalBinding({ commands: ["git status"], fileWrites: [{ path: "docs/a.md", content: "hi" }] });
  assert.ok((await verifyApprovalBinding(binding, { commands: ["git status"], fileWrites: [{ path: "docs/a.md", content: "hi" }] })).ok);
  assert.equal((await verifyApprovalBinding(binding, { commands: ["git status"], fileWrites: [{ path: "docs/a.md", content: "tampered" }] })).ok, false);
  assert.ok(batchTouchesInstructionFiles({ fileWrites: [{ path: "AGENTS.md" }] }));
  assert.equal(batchTouchesInstructionFiles({ commands: ["cat AGENTS.md"] }), false);
  const card = buildApprovalCard({ toolName: "create_file", args: { path: "docs/a.md", content: "hi" }, branch: "code/task-abcdef123456", fileWrites: [{ path: "docs/a.md", content: "hi" }] });
  assert.match(card.detail, /写入文件 docs\/a\.md/);
  assert.ok(card.rawDetail, "raw JSON folded, not main detail");
});

test("铁律四 叙述只认事件：失败人话加下一步，不甩裸错误码", () => {
  const { humanMessage } = humanizeToolError("github_mcp_tool_error:non_main_branch_required");
  assert.match(humanMessage, /没有写入/);
  assert.match(humanMessage, /重新发送/);
  assert.ok(!humanMessage.startsWith("github_mcp_tool_error"));
});

test("铁律五 模型先测后入池：任务排位只含探针全过模型", () => {
  const results = readFileSync(new URL("../../docs/model-probe-results.md", import.meta.url), "utf8");
  for (const { provider, model } of TASK_PRIORITY_MODELS) {
    assert.ok(results.includes(model), provider + "/" + model + " must appear in probe results");
  }
  assert.ok(!TASK_PRIORITY_MODELS.some((m) => m.model.includes("glm-5.3") || m.model.includes("particle")),
    "probe-failed GLM 5.3 / Particle-1 must not lead task turns");
});

test("铁律六 真实路径验收：触发句零模型合成全批卡（真实入口等价段）", () => {
  // Full click-through lives in explicit-write-batch + approval-click-chain
  // suites and the production self-check; here the entry parse is pinned.
  const parsed = parseExplicitExecIntent('执行 workspace_exec 写批：在任务分支创建文件 docs/exec-loop-probe-20261227.md，内容一行 exec loop probe 2026-12-27，然后 git status');
  assert.deepEqual(parsed.fileWrites, [{ path: "docs/exec-loop-probe-20261227.md", content: "exec loop probe 2026-12-27" }]);
  assert.deepEqual(parsed.commands, ["git status"]);
});

test("铁律七 失败响亮成功有据：错误分类人话，SKIPPED 不算 PASS 的口径在铁律文档", () => {
  const doc = readFileSync(new URL("../../docs/INVARIANTS.md", import.meta.url), "utf8");
  assert.match(doc, /SKIPPED、NOT_RUN\s*\n?单列，永远不算 PASS/);
  assert.match(humanizeToolError("provider_rate_limited").humanMessage, /模型服务暂时不可用|重试/);
});

test("铁律八 清理而非叠加：Secret 与 79 工具先经批准写进铁律", () => {
  const doc = readFileSync(new URL("../../docs/INVARIANTS.md", import.meta.url), "utf8");
  assert.match(doc, /动 Secret、动 79 工具清单，永远先经用户当次明确批准/);
  assert.match(doc, /不新旧并存、不加兼容层/);
  const agents = readFileSync(new URL("../../AGENTS.md", import.meta.url), "utf8");
  assert.ok(agents.startsWith("> **铁律优先**"), "AGENTS.md references invariants first");
});

test("铁律九 普通对话不挂工具：你好零工具，任务意图才挂", async () => {
  assert.equal(isTaskLikeMessage("你好"), false);
  let seenTools = null;
  const task = { taskId: "chat-inv9", userId: "u1", repo: "tianxin1300/openmanus-v2", status: "CHAT", messages: [] };
  const provider = {
    lastUsed: { provider: "groq", model: "openai/gpt-oss-20b" },
    async completeDetailed(_msgs, opts) { seenTools = opts.tools; return { text: "你好！", tool_calls: [] }; },
  };
  const res = await runChatToolLoop({
    env: {}, user: { userId: "u1" }, repo: task.repo, chatTask: task, canonicalThread: task,
    provider, message: "你好", explicitMessage: "你好",
    persist: async ({ reply }) => ({ ...task, reply }),
    listSpecs: async () => [{ name: "create_file", description: "x", inputSchema: { type: "object", properties: { repo: { type: "string" } } } }],
  });
  assert.deepEqual(seenTools, [], "ordinary chat mounts no tools");
  const body = res; // structured step result
  assert.equal(body.reply, "你好！");
  assert.equal(body.hasToolCalls, false);
});
