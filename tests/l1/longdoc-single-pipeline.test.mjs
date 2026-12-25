import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { LONGDOC_DEFAULT_TIMEOUT_MS, measureLongDocWriteToVerify, persistMarkdownToBranch } from "../../src/orchestrator/longdoc.mjs";
import { extractTargetFilename, extractLongDocSpec } from "../../src/orchestrator/longdoc-gate.mjs";
import { generateChapterWithContinuation } from "../../src/orchestrator/longdoc.mjs";

test("long-form filenames come from the document title and respect explicit Markdown paths", () => {
  assert.equal(extractTargetFilename("请写一篇论文《聚合体 V2 任务调度架构》"), "docs/聚合体-V2-任务调度架构.md");
  assert.equal(extractTargetFilename("写一篇关于智能体调度的论文"), "docs/智能体调度.md");
  assert.equal(extractTargetFilename("撰写论文并保存到 docs/research/thesis.md"), "docs/research/thesis.md");
  assert.equal(extractLongDocSpec("写一篇关于智能体调度的论文").targetPath, "docs/智能体调度.md");
  assert.equal(LONGDOC_DEFAULT_TIMEOUT_MS, 60000);
});

test("each long-document model call emits heartbeats around the bounded request", async () => {
  const heartbeats = [];
  const body = "## 第一章：任务调度\n\n" + "这是一段用于测试章节正文完整性和实际写入长度的内容，覆盖任务状态、权限隔离、执行恢复、验证证据与失败处理。".repeat(50) + "\n" + "<!-- CHAPTER_COMPLETE -->";
  const provider = {
    provider: "test",
    model: "test-model",
    async completeDetailed(_messages, options) {
      assert.equal(options.timeoutMs, 60000);
      return { text: body, finish_reason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, provider: "test", model: "test-model" };
    },
  };
  const result = await generateChapterWithContinuation({
    env: {}, provider, instruction: "写一篇架构论文", chapterTitle: "第一章：任务调度",
    targetChars: 2000, minChars: 2000, onHeartbeat: async (item) => heartbeats.push(item),
  });
  assert.equal(result.gatePassed, true);
  assert.equal(heartbeats.length, 2);
  assert.match(heartbeats[0].phase, /请求/);
  assert.match(heartbeats[1].phase, /响应/);
});

test("long-form tasks bypass the generic dynamic planner and use chapter progress only", async () => {
  const entry = await readFile(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8");
  const runner = await readFile(new URL("../../src/orchestrator/runner.mjs", import.meta.url), "utf8");
  assert.match(entry, /else if \(longDocSpec\.enabled\)\s*\{\s*modelSteps = \[\];/);
  assert.match(runner, /!task\.longDoc\?\.enabled\) throw new Error\("model_plan_empty"\)/);
  assert.match(runner, /executeLongDocWorkStep/);
  const writtenAt = "2026-12-25T06:00:00.000Z";
  assert.deepEqual(measureLongDocWriteToVerify(writtenAt, "2026-12-25T06:00:30.000Z"), {
    finalWrittenAt: writtenAt, verificationStartedAt: "2026-12-25T06:00:30.000Z", writeToVerifyMs: 30000, exceeded: false,
  });
  assert.equal(measureLongDocWriteToVerify(writtenAt, "2026-12-25T06:00:30.001Z").writeToVerifyMs, 30001);
  assert.equal(measureLongDocWriteToVerify(writtenAt, "2026-12-25T06:00:30.001Z").exceeded, true);
  assert.equal(measureLongDocWriteToVerify("invalid", "2026-12-25T06:00:30.001Z"), null);
  assert.doesNotMatch(runner, /waitForChecks\(/);
});
