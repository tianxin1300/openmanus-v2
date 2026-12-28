// 2026-12-28 retest #2 defects (invariants 1/4/7/10): final write
// report omitted the commit SHA (model-narrated), 0ms Thought noise
// rows, bare tool names in the body. Server now assembles the
// report deterministically on every write path.
import test from "node:test";
import assert from "node:assert/strict";
import { buildWriteReport, finalizeAssistantReply, humanizeToolNamesInText } from "../../src/orchestrator/write-report.mjs";
import { executeConfirmedCommand } from "../../src/orchestrator/command-execution.mjs";
import { executeApprovedMcpWrite } from "../../src/orchestrator/tool-loop-write.mjs";
import { createTaskState, reduceTaskEvent } from "../../frontend/js/task-panel.mjs";
import { formatTaskStepMeta, isNoiseThoughtStep } from "../../frontend/js/summary-format.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

const REPO = "tianxin1300/openmanus-v2";
const SHA = "c7821307d47a34edc66ed9d541942b6189c4dbee";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };
const ENV = () => ({ ...githubAppTestBindings([REPO]), AUTH_ALLOWED_REPOS: REPO });
const mcpText = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
const assertFour = (reply, branch, file) => {
  assert.ok(reply.includes(branch), "branch in report: " + reply);
  assert.ok(reply.includes(file), "file in report: " + reply);
  assert.ok(reply.includes(SHA), "full SHA in report: " + reply);
  assert.match(reply, /检查：我重新打开确认过/, "check in report: " + reply); assert.doesNotMatch(reply, /回读|git status|workspace_exec/);
};

test("铁律一/四/七 buildWriteReport always carries branch/files/SHA/readback, missing facts stated", () => {
  const report = buildWriteReport({
    branch: "code/task-9f3594d7a2a8", files: ["docs/retest-1228.md"], commitSha: SHA,
    readback: { verified: true, summary: "回读验证通过：分支 head 一致。" }, commands: ["git status"],
  });
  assertFour(report, "code/task-9f3594d7a2a8", "docs/retest-1228.md");
  const missing = buildWriteReport({ branch: "code/task-x", files: [], commitSha: "", readback: null });
  assert.match(missing, /文件：这次没有留下文件改动记录/);
  assert.match(missing, /提交编号：还没拿到/);
  assert.match(missing, /检查：没能确认/);
});

test("铁律四 model report round cannot omit SHA: finalize appends server report, no duplicate when complete", () => {
  const toolMsg = { role: "tool", tool_call_id: "tc-1", name: "workspace_exec", content: JSON.stringify({
    ok: true, decision: "approved", branch: "code/task-9f3594d7a2a8", after_sha: SHA,
    changed_paths: ["docs/retest-1228.md"], verified: true, verification: "回读验证通过：head 一致。", commands: ["git status"],
  }) };
  const omitted = finalizeAssistantReply("文件已经建好了，用 create_file 写的。", [toolMsg]);
  assertFour(omitted, "code/task-9f3594d7a2a8", "docs/retest-1228.md");
  assert.doesNotMatch(omitted, /create_file/);
  const complete = finalizeAssistantReply(omitted, [toolMsg]);
  assert.equal(complete.split(SHA).length - 1, 1, "complete report is not duplicated");
  const readOnly = finalizeAssistantReply("查完了。", [{ role: "tool", content: JSON.stringify({ ok: true, branch: "main" }) }]);
  assert.equal(readOnly, "查完了。", "read-only results grow no write report");
});

test("正文工具名改人话，代码块/路径/引用/引文保留", () => {
  const input = [
    "我用create_file创建，又跑了workspace_exec，batch_patch也用了。",
    "内联 `create_file` 是裸露，命令 `git status` 保留，路径 docs/create_file.md 保留。",
    "引用「create_file」和用户原话 \"workspace_exec\" 保留。",
    "> create_file 引文保留",
    "```js",
    "create_file()",
    "```",
  ].join("\n");
  const out = humanizeToolNamesInText(input);
  assert.match(out, /用创建文件创建/);
  assert.match(out, /跑了执行命令/);
  assert.match(out, /批量修改文件也用了/);
  assert.match(out, /内联 创建文件 是裸露/);
  assert.ok(out.includes("`git status`"));
  assert.ok(out.includes("docs/create_file.md"));
  assert.ok(out.includes("「create_file」"));
  assert.ok(out.includes('"workspace_exec"'));
  assert.ok(out.includes("> create_file 引文保留"));
  assert.ok(out.includes("```js\ncreate_file()\n```"));
});

test("铁律四 workspace_exec 写批（模板/模型路同一执行函数）回读后确定性汇报，模型不参与", async () => {
  let modelCalls = 0;
  const calls = [];
  const result = await executeConfirmedCommand({
    env: {}, user: USER, repo: REPO,
    task: { taskId: "chat-report-2", status: "CHAT" },
    commands: ["git status"], branch: "code/task-9f3594d7a2a8",
    fileWrites: [{ path: "docs/retest-1228.md", content: "hi\n" }],
    provider: { async complete() { modelCalls += 1; return "建好了。"; } },
    principal: { ...USER },
    executeWorkspace: async () => ({
      ok: true, status: "completed", logs: ["clean"],
      before_sha: "a".repeat(40), after_sha: SHA, changed_paths: ["docs/retest-1228.md"],
    }),
    ensureWriteBranchImpl: async () => {},
    callTool: async (_e, name, args) => {
      calls.push(name);
      if (name === "get_branch") return mcpText({ name: args.branch, commit: { sha: SHA } });
      if (name === "get_file") return mcpText({ path: args.path, content: "hi\n", sha: "d".repeat(40) });
      if (name.startsWith("blob_upload")) return mcpText({ upload_id: "u1", sha: "e".repeat(40), size_bytes: 3, received_size: 3 });
      throw new Error("unexpected " + name);
    },
  });
  assert.equal(result.status, 200);
  assertFour(result.reply, "code/task-9f3594d7a2a8", "docs/retest-1228.md");
  assert.equal(modelCalls, 0, "write report never calls the narration model");
  assert.ok(calls.includes("get_branch") && calls.includes("get_file"), "real readback ran: " + calls.join(","));
  assert.equal(result.execution.verified, true);
});

test("铁律四 MCP create_file/batch_patch 批准路确定性汇报四要素，模型不参与", async () => {
  for (const [toolName, args, execObj] of [
    ["create_file", { repo: REPO, branch: "code/task-mcp1", path: "docs/a.md", content: "hello\n" }, { commit: { sha: SHA } }],
    ["batch_patch", { repo: REPO, branch: "code/task-mcp1", patches: [{ path: "docs/a.md", search: "x", replace: "y" }] }, { commit_sha: SHA, changed_paths: ["docs/a.md"] }],
  ]) {
    const res = await executeApprovedMcpWrite({
      env: ENV(), user: USER, repo: REPO,
      task: { taskId: "chat-mcp", repo: REPO }, conversationThread: { taskId: "chat-mcp", repo: REPO },
      pendingAction: { knownParams: { toolName, branch: "code/task-mcp1", toolCallId: "c1", args } },
      provider: { async complete() { throw new Error("model_must_not_narrate_write_report"); } },
      persist: async ({ reply, execution }) => ({ taskId: "chat-mcp", repo: REPO, reply, execution }),
      callTool: async (_e, name, callArgs) => {
        if (name === toolName) return mcpText(execObj);
        if (name === "get_file") return mcpText({ path: callArgs.path, content: "hello\n" });
        if (name === "get_branch") return mcpText({ name: callArgs.branch, commit: { sha: SHA } });
        throw new Error("unexpected " + name);
      },
      ensureWriteBranchImpl: async ({ branch }) => ({ branch, headSha: "a".repeat(40), created: true, verified: true }),
    });
    const body = await res.json();
    assert.equal(body.verified, true, toolName);
    assertFour(body.reply, "code/task-mcp1", "docs/a.md");
    assert.doesNotMatch(body.reply, new RegExp(toolName), "no bare tool name in body");
  }
});

test("动作行 Thought 噪音过滤：plan/0ms/无内容不进时间线，真 Thought 保留", () => {
  const state = createTaskState({ taskId: "t-noise", repo: REPO, turnId: "turn-1" });
  const at = new Date().toISOString();
  reduceTaskEvent(state, { seq: 1, type: "turn.stage", kind: "plan", at, data: { stage: "model_generating", label: "模型生成中" } });
  reduceTaskEvent(state, { seq: 2, type: "thought", at, data: { text: "", durationMs: 0 } });
  reduceTaskEvent(state, { seq: 3, type: "thought", at, data: { text: "想", durationMs: 0 } });
  reduceTaskEvent(state, { seq: 4, type: "thought", at, data: { durationMs: 900 } });
  assert.equal(state.steps.length, 0, "noise thought rows never enter the timeline");
  reduceTaskEvent(state, { seq: 5, type: "thought", at, data: { text: "想清楚了", durationMs: 1200 } });
  assert.equal(state.steps.length, 1, "real thought row kept");
  assert.equal(isNoiseThoughtStep({ kind: "thought", title: "", durationMs: 0 }), true);
  assert.equal(formatTaskStepMeta({ kind: "thought", durationMs: 0 }), "", "no 0ms meta");
});
