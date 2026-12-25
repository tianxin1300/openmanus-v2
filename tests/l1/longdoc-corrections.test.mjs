import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { generateChapterWithContinuation, getLongDocCorrections } from "../../src/orchestrator/longdoc.mjs";

function makeRichParagraphs(targetChars = 2200) {
  let out = "";
  while (out.length < targetChars) out += "后续章节应结合系统边界、真实故障证据、恢复流程和验收结果展开论证，避免只重复前文摘要。\n\n";
  return out;
}

test("task corrections are read and injected into the next chapter model input", async () => {
  const correction = "下一章必须增加 GitHub App Installation 失败根因和生产日志证据";
  const task = {
    turnMessageStartIndex: 0,
    messages: [
      { role: "user", content: "写一篇长文" },
      { role: "assistant", content: "这是一条助手回复，不能混入用户纠偏。" },
      { role: "user", content: correction, metaType: "task_correction" },
    ],
  };
  const corrections = getLongDocCorrections(task);
  assert.equal(corrections, correction);
  let seen = "";
  const provider = {
    provider: "openrouter",
    model: "test-model",
    async completeDetailed(messages) {
      seen = messages.map((message) => message.content || "").join("\n");
      return {
        text: "## 下一章\n\n" + makeRichParagraphs() + "\n<!-- CHAPTER_COMPLETE -->",
        finish_reason: "stop", usage: {}, provider: "openrouter", model: "test-model",
      };
    },
  };
  const result = await generateChapterWithContinuation({
    provider, instruction: "写一篇长文", chapterTitle: "下一章", chapterIndex: 1, totalChapters: 3,
    corrections, targetChars: 2200, minChars: 2000,
  });
  assert.equal(result.gatePassed, true);
  assert.ok(seen.includes(correction), "correction must be present in the actual model input");
});

test("longdoc orchestration reads task corrections for planning and passes them to each chapter", async () => {
  const source = await readFile(new URL("../../src/orchestrator/longdoc.mjs", import.meta.url), "utf8");
  assert.match(source, /const correctionText = getLongDocCorrections\(task\)/);
  assert.match(source, /corrections: getLongDocCorrections\(task\)/);
  assert.match(source, /用户后续纠偏要求（必须应用）/);
  assert.match(source, /用户后续纠偏要求（必须应用于本章）/);
});
