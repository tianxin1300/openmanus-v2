import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { patchFiles, splitUtf8Chunks, isProseMarkdownPath } from "../../src/tools/github.mjs";
import { isSafeHttpUrl } from "../../frontend/js/markdown.mjs";
import { t } from "../../frontend/js/i18n.mjs";

const repo = "tianxin1300/openmanus-v2";

function makeChunkMockEnv(initialContent = "", { failAtChunk = -1, stallBranchAtChunk = -1 } = {}) {
  let seq = 1;
  const sha = () => seq.toString(16).padStart(40, "0");
  let branchSha = sha();
  let file = initialContent;
  const calls = [];
  let writes = 0;
  const env = {
    MCP_DISPATCH_TOKEN: "test-token",
    AUTH_ALLOWED_REPOS: repo,
    MY_GITHUB_MCP: {
      async fetch(request) {
        const rpc = await request.json();
        const { name, arguments: args } = rpc.params;
        calls.push({ name, args });
        let result;
        if (name === "get_branch") {
          result = { name: args.branch, commit: { sha: branchSha } };
        } else if (name === "get_file") {
          result = file;
        } else if (name === "create_file") {
          writes++;
          if (writes === failAtChunk) throw new Error("simulated_write_error");
          file = args.content;
          if (writes !== stallBranchAtChunk) { seq++; branchSha = sha(); }
          result = { head_sha: branchSha };
        } else if (name === "patch_file") {
          writes++;
          if (writes === failAtChunk) throw new Error("simulated_write_error");
          assert.equal(file.split(args.search).length - 1, 1, "patch_file search must match uniquely");
          file = file.replace(args.search, () => args.replace);
          if (writes !== stallBranchAtChunk) { seq++; branchSha = sha(); }
          result = { head_sha: branchSha };
        } else {
          throw new Error("unexpected_mcp_call:" + name);
        }
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] } });
      },
    },
  };
  return { env, baseSha: "1".padStart(40, "0"), calls, getFile: () => file, getSha: () => branchSha };
}

test("dead configs: execLogs rename, real MCP toolCount, preview changed files, and no fake 54 in fixture", async () => {
  const [i18n, tools, app, fv, fixture] = await Promise.all([
    readFile(new URL("../../frontend/js/i18n.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../frontend/js/tools-sheet.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../frontend/js/file-viewer.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../frontend/js/fixture.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(i18n, /execLogs:\s*"执行日志"/);
  assert.match(i18n, /execLogs:\s*"Execution logs"/);
  assert.match(i18n, /previewChangedFiles:\s*"本任务改动文件"/);
  assert.match(i18n, /previewEmptyNoTask:/);
  assert.match(i18n, /previewEmptyNoDiff:/);
  assert.match(i18n, /previewRendered:/);
  assert.match(i18n, /previewSource:/);
  assert.ok(t("execLogs"));

  assert.match(tools, /terminal:\s*t\("execLogs"\)/);
  assert.match(tools, /#tool-row-terminal/);
  assert.match(tools, /typeof mcp\.toolCount === "number" \? mcp\.toolCount : mcpTools\.length/);
  assert.match(tools, /api\.diff\(task\.taskId/);
  assert.match(tools, /preview-file-row/);
  assert.match(tools, /preview-secondary/);
  assert.match(tools, /\/\^https\?:\\\/\\\//);
  assert.doesNotMatch(fixture, /54/);

  assert.match(app, /fileViewer\.openReview\(diffPayload,\s*\{\s*focusPath:\s*path \|\| "",\s*mode:\s*mode \|\| "diff"\s*\}\)/);
  assert.match(fv, /const cacheKey = \(p\) => activeRef\(\) \+ ":" \+ p;/);
  assert.match(fv, /getTask\?\.\(\)\?\.headSha \|\| getTask\?\.\(\)\?\.branch/);
  assert.match(fv, /renderMarkdown\(mdBox,/);
  assert.match(fv, /t\("previewRendered"\)/);
  assert.match(fv, /t\("previewSource"\)/);
});

test("markdown security: isSafeHttpUrl blocks dangerous schemes and zero innerHTML", async () => {
  assert.equal(isSafeHttpUrl("https://github.com/tianxin1300/openmanus-v2"), true);
  assert.equal(isSafeHttpUrl("http://example.com/a"), true);
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
  assert.equal(isSafeHttpUrl("data:text/html,<script>alert(1)</script>"), false);
  assert.equal(isSafeHttpUrl("vbscript:msgbox(1)"), false);
  assert.equal(isSafeHttpUrl("not-a-url"), false);
  const mdSrc = await readFile(new URL("../../frontend/js/markdown.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(mdSrc, /innerHTML|outerHTML|document\.write/);
});

test("splitUtf8Chunks preserves multi-byte UTF-8 characters strictly under byte limit", () => {
  const sample = "第一章：星海归途\n".repeat(30) + "🚀".repeat(12);
  const chunks = splitUtf8Chunks(sample, 120);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(""), sample);
  const enc = new TextEncoder();
  for (const c of chunks) {
    assert.ok(enc.encode(c).byteLength <= 120);
    assert.doesNotMatch(c, /\uFFFD/);
  }
});

test("patchFiles chunks long prose .md (>500 lines) cleanly without truncating", async () => {
  assert.equal(isProseMarkdownPath("docs/novel.md"), true);
  assert.equal(isProseMarkdownPath("src/index.mjs"), false);
  const lines = Array.from({ length: 700 }, (_, i) => `## 第 ${i + 1} 节：关于长文落盘与分支预览的验证记录内容`);
  const fullDoc = lines.join("\n") + "\n";
  const mock = makeChunkMockEnv("");
  const res = await patchFiles(
    mock.env, repo, mock.baseSha, "code/task-longdoc",
    [{ action: "create", path: "docs/long-article.md", content: fullDoc }],
    { authorizedRepos: [repo] },
    { chunkBytes: 4000 }
  );
  assert.equal(mock.getFile(), fullDoc);
  assert.equal(mock.calls.filter((c) => c.name === "create_file").length, 1);
  assert.ok(mock.calls.filter((c) => c.name === "patch_file").length >= 3);
  assert.equal(res.headSha, mock.getSha());
  assert.equal(res.changes[0].truncated, true);
});

test("patchFiles chunks middle-of-file patch at exact cursor position", async () => {
  const prefix = "HEADER\n" + "前文内容保持不变。\n".repeat(12);
  const suffix = "\n" + "尾部内容保持不变。\n".repeat(12) + "FOOTER\n";
  const target = "REPLACE_ME_UNIQUE_MARKER";
  const replacement = Array.from({ length: 40 }, (_, i) => `段落${i + 1}-测试中间分片精确插入内容;`).join("\n");
  const mock = makeChunkMockEnv(prefix + target + suffix);
  await patchFiles(
    mock.env, repo, mock.baseSha, "code/task-midpatch",
    [{ action: "patch", path: "docs/mid.md", search: target, replace: replacement }],
    { authorizedRepos: [repo] },
    { chunkBytes: 512 }
  );
  assert.equal(mock.getFile(), prefix + replacement + suffix);
});

test("patchFiles still enforces 500-line limit on code files and fails closed on stalled chunk writes", async () => {
  const longCode = Array.from({ length: 505 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  const mockCode = makeChunkMockEnv("");
  await assert.rejects(
    () => patchFiles(mockCode.env, repo, mockCode.baseSha, "code/task-bigcode", [{ action: "create", path: "src/big.mjs", content: longCode }], { authorizedRepos: [repo] }),
    /file_line_limit_exceeded/
  );

  const longMd = Array.from({ length: 80 }, (_, i) => `第${i + 1}行：写失败测试不能截断冒充完成。`).join("\n");
  const mockFail = makeChunkMockEnv("", { stallBranchAtChunk: 2 });
  await assert.rejects(
    () => patchFiles(mockFail.env, repo, mockFail.baseSha, "code/task-stall", [{ action: "create", path: "docs/fail.md", content: longMd }], { authorizedRepos: [repo] }, { chunkBytes: 512 }),
    /github_mcp_write_did_not_advance_branch/
  );
});

test("long-document requests use the dedicated chapter pipeline instead of generic model steps", async () => {
  const [entry, runner, gate] = await Promise.all([
    readFile(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../src/orchestrator/runner.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../src/orchestrator/longdoc-gate.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(gate, /hasLongNoun/);
  assert.match(gate, /hasWritingVerb/);
  assert.match(gate, /parseRequestedCharCount/);
  assert.match(entry, /extractLongDocSpec/);
  assert.match(entry, /longDocSpec\.enabled/);
  assert.match(runner, /task\.longDoc\?\.enabled/);
  assert.match(runner, /executeLongDocWorkStep/);
});
