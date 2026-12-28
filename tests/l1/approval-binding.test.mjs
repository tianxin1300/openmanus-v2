import test from "node:test";
import assert from "node:assert/strict";
import { batchTouchesInstructionFiles, buildApprovalBinding, buildFileWritePreviews, sanitizePreview, verifyApprovalBinding } from "../../src/orchestrator/approval-binding.mjs";
import { buildWriteBatchApproval } from "../../src/orchestrator/write-batch.mjs";
import { resolveApprovalCard } from "../../src/orchestrator/approval-card.mjs";

test("preview shows path bytes sha256, redacts secrets, escapes controls, marks truncation", async () => {
  const content = "api_key = sk-1234567890abcdef\nbell\u0007zero\u200bwidth\n" + "x".repeat(3000);
  const [preview] = await buildFileWritePreviews([{ path: "docs/a.md", content }], {});
  assert.equal(preview.path, "docs/a.md");
  assert.equal(preview.bytes, new TextEncoder().encode(content).length);
  assert.match(preview.sha256, /^[0-9a-f]{64}$/);
  assert.ok(!preview.preview.includes("sk-1234567890abcdef"));
  assert.ok(preview.preview.includes("[redacted]"));
  assert.ok(preview.preview.includes("\\u0007"));
  assert.ok(preview.preview.includes("\\u200b"));
  assert.equal(preview.previewTruncated, true);
  assert.ok(preview.omittedChars > 0);
});

test("binding verifies intact batch and rejects tamper, disappearance, addition, command drift", async () => {
  const batch = { commands: ["git status"], fileWrites: [{ path: "docs/a.md", content: "hello" }], patchBlobSha: "" };
  const binding = await buildApprovalBinding(batch);
  assert.equal((await verifyApprovalBinding(binding, batch)).ok, true);
  const tampered = await verifyApprovalBinding(binding, { ...batch, fileWrites: [{ path: "docs/a.md", content: "evil" }] });
  assert.equal(tampered.ok, false);
  assert.match(tampered.reasons.join(" "), /内容已经变了/);
  const gone = await verifyApprovalBinding(binding, { ...batch, fileWrites: [] });
  assert.match(gone.reasons.join(" "), /已消失/);
  const added = await verifyApprovalBinding(binding, { ...batch, fileWrites: [...batch.fileWrites, { path: "docs/b.md", content: "x" }] });
  assert.match(added.reasons.join(" "), /新增/);
  const drift = await verifyApprovalBinding(binding, { ...batch, commands: ["git diff"] });
  assert.equal(drift.ok, false);
  assert.equal((await verifyApprovalBinding(null, batch)).ok, false);
});

test("write batch card carries preview+hash; resolved card strips preview", async () => {
  const batch = await buildWriteBatchApproval({
    env: {}, repo: "o/r", taskId: "chat-test", boundBranch: null,
    fragments: [{ callId: "c1", commands: ["git status"], patchBlobSha: null, fileWrites: [{ path: "docs/a.md", content: "hello world" }], source: "explicit_write_batch", timeoutMs: null, highImpact: false, startedMs: Date.now() }],
  });
  assert.equal(batch.ok, true);
  const card = batch.approvalCard;
  assert.equal(card.fileWrites[0].path, "docs/a.md");
  assert.equal(card.fileWrites[0].bytes, 11);
  assert.match(card.fileWrites[0].sha256, /^[0-9a-f]{64}$/);
  assert.ok(card.detail.includes("hello world"));
  assert.ok(card.detail.includes(card.fileWrites[0].sha256));
  assert.equal(batch.pendingAction.knownParams.approvalBinding.batchSha256, card.approvalBinding.batchSha256);
  const resolved = resolveApprovalCard(card, "approved");
  assert.equal(resolved.fileWrites[0].preview, undefined);
  assert.equal(resolved.fileWrites[0].bytes, 11);
  assert.ok(!resolved.detail.includes("hello world"));
});

test("instruction files force approval; pure reads do not", async () => {
  for (const path of ["CLAUDE.md", "AGENTS.md", "docs/GEMINI.md", ".cursor/rules/x.mdc", ".codex/config.toml", ".gemini/settings.json", ".git/hooks/pre-commit", ".husky/pre-commit"]) {
    assert.equal(batchTouchesInstructionFiles({ fileWrites: [{ path, content: "x" }] }), true, path);
  }
  assert.equal(batchTouchesInstructionFiles({ commands: ["cat AGENTS.md"] }), false);
  assert.equal(batchTouchesInstructionFiles({ commands: ["grep foo CLAUDE.md"] }), false);
  assert.equal(batchTouchesInstructionFiles({ commands: ["cp tmp.md AGENTS.md"] }), true);
  const batch = await buildWriteBatchApproval({
    env: {}, repo: "o/r", taskId: "chat-test", boundBranch: null,
    fragments: [{ callId: "c1", commands: ["git status"], patchBlobSha: null, fileWrites: [{ path: "AGENTS.md", content: "rules" }], source: "explicit_write_batch", timeoutMs: null, highImpact: false, startedMs: Date.now() }],
  });
  assert.equal(batch.instructionFiles, true);
  assert.equal(batch.approvalCard.highImpact, true);
});

test("sanitizePreview leaves ordinary content readable", () => {
  const { preview, previewTruncated } = sanitizePreview("exec loop probe line\nsecond line", {});
  assert.equal(preview, "exec loop probe line\nsecond line");
  assert.equal(previewTruncated, false);
});
