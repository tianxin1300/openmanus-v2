import { HIGH_IMPACT_WRITE_TOOLS } from "../tools/mcp-catalog.mjs";
import { AWAITING_APPROVAL_REPLY, isApprovalPending } from "./pending-action.mjs";

const WRITE_TOOL_LABELS = Object.freeze({
  close_pr: "关闭 PR",
  merge_pr: "合并 PR",
  update_pr: "更新 PR",
  create_pr: "创建 PR",
  delete_branch: "删除分支",
  create_branch: "创建分支",
  delete_file: "删除文件",
  create_file: "创建文件",
  update_file: "修改文件",
  patch_file: "修改文件",
  batch_patch: "批量修改文件",
  move_file: "移动文件",
  update_ref: "更新引用",
  cancel_run: "取消运行",
  dispatch_workflow: "触发工作流",
});

export function buildApprovalCard({
  pendingAction,
  toolName = "",
  args = {},
  repo = "",
  branch = null,
  command = "",
  commands = [],
  patchBlobSha = "",
  fileWrites = [],
  fileWritePreviews = [],
  approvalBinding = null,
  timeoutMs = null,
  highImpact = null,
} = {}) {
  const actionType = pendingAction?.actionType || (toolName === "workspace_exec" ? "command_confirmation" : "mcp_write_approval");
  const isCommand = actionType === "command_confirmation";
  const targetRepo = args?.repo || repo || pendingAction?.knownParams?.repo || "";
  const targetBranch = branch || pendingAction?.knownParams?.branch || null;
  const isHighImpact = highImpact !== null
    ? Boolean(highImpact)
    : isCommand
      ? Boolean(pendingAction?.highImpact)
      : HIGH_IMPACT_WRITE_TOOLS.has(toolName);

  let title = "需要批准";
  let summary = "";
  let detail = "";

  const batch = (Array.isArray(commands) && commands.length
    ? commands
    : (Array.isArray(pendingAction?.knownParams?.commands) && pendingAction.knownParams.commands.length
      ? pendingAction.knownParams.commands
      : [command || pendingAction?.knownParams?.command || ""])).map((c) => String(c)).filter(Boolean);
  const patchSha = String(patchBlobSha || pendingAction?.knownParams?.patchBlobSha || "");
  const writes = (Array.isArray(fileWrites) && fileWrites.length ? fileWrites : (pendingAction?.knownParams?.fileWrites || []))
    .filter((w) => w?.path).map((w) => ({ path: String(w.path), content: String(w.content ?? "") }));
  const previews = Array.isArray(fileWritePreviews) && fileWritePreviews.length ? fileWritePreviews : writes.map((w) => ({ path: w.path, bytes: new TextEncoder().encode(w.content).length, sha256: "", preview: w.content, previewTruncated: false, omittedChars: 0 }));
  const previewLines = previews.flatMap((w) => [
    "写入文件 " + w.path + "（" + w.bytes + " 字节" + (w.sha256 ? "，SHA-256 " + w.sha256 : "") + "）",
    "内容预览：\n" + w.preview + (w.previewTruncated ? "\n…（预览截断，省略 " + w.omittedChars + " 个字符）" : ""),
  ]);
  if (isCommand) {
    title = isHighImpact ? "高风险命令需批准" : "执行命令需批准";
    summary = "等待批准，尚未执行：" + (writes.length
      ? "即将创建文件 " + writes.map((w) => w.path).join("、") + " 并执行写批"
      : isHighImpact
        ? "即将执行可能修改代码、文件或线上环境的命令"
        : "即将执行可能产生修改副作用的命令")
      + (batch.length > 1 ? "（共 " + batch.length + " 条，批准后整批执行）" : "")
      + (targetBranch ? "，批准后将先确认或创建分支 " + targetBranch + " 并回读，再在该分支上执行" : "")
      + (patchSha ? "，并先应用 patch blob " + patchSha.slice(0, 12) + "…" : "")
      + "。";
    // The card shows every command in the batch; approval covers exactly
    // this list (plus the patch), nothing is truncated away.
    detail = [
      ...previewLines,
      ...(patchSha ? ["patch_blob_sha: " + patchSha] : []),
      ...batch.map((c, i) => (batch.length > 1 || writes.length ? (i + 1) + ". " : "") + c),
    ].join("\n");
  } else {
    const label = WRITE_TOOL_LABELS[toolName] || ("执行写操作：" + toolName);
    title = label;
    if (toolName === "close_pr" && args?.pr_number) {
      summary = "等待批准，尚未执行：将关闭 " + (targetRepo || "当前仓库") + " 的 PR #" + args.pr_number + "（不合并、不删除分支），执行后自动回读状态。";
    } else if (toolName === "merge_pr" && args?.pr_number) {
      summary = "等待批准，尚未执行：将合并 " + (targetRepo || "当前仓库") + " 的 PR #" + args.pr_number + "，批准后执行并自动回读状态。";
    } else if (toolName === "delete_branch" && args?.branch) {
      summary = "等待批准，尚未执行：将删除 " + (targetRepo || "当前仓库") + " 的分支 " + args.branch + "，批准后执行并自动回读确认。";
    } else if (toolName === "delete_file" && args?.path) {
      summary = "等待批准，尚未执行：将删除文件 " + args.path + (targetBranch ? "（分支 " + targetBranch + "）" : "") + "，批准后执行并自动回读确认。";
    } else if (previews.length) {
      summary = "等待批准，尚未执行：将" + label + " " + previews.map((w) => w.path).join("、") + (targetBranch ? "，批准后将先确认或创建分支 " + targetBranch + " 并回读，再写文件" : "") + "，执行后自动回读确认。";
    } else {
      summary = "等待批准，尚未执行：将调用写操作工具 " + toolName + (targetRepo ? "（" + targetRepo + "）" : "") + "。";
    }
    // Human layout first (path/preview/bytes/SHA-256); the raw JSON
    // rides in rawDetail for the card's folded section, never as the
    // main detail (08:44 retest card showed bare JSON).
    detail = previewLines.length
      ? [...previewLines, ...(targetBranch ? ["目标分支 " + targetBranch + "（批准后先确认或创建并回读，再写文件）"] : [])].join("\n")
      : [summary, ...(targetBranch ? ["目标分支 " + targetBranch] : [])].join("\n");
  }

  return {
    cardId: "ac-" + crypto.randomUUID().slice(0, 12),
    actionId: pendingAction?.actionId || "",
    toolCallIds: pendingAction?.knownParams?.toolCallIds?.length
      ? [...pendingAction.knownParams.toolCallIds]
      : (pendingAction?.knownParams?.toolCallId ? [pendingAction.knownParams.toolCallId] : []),
    actionType,
    toolName: toolName || (isCommand ? "workspace_exec" : ""),
    repo: targetRepo,
    branch: targetBranch,
    title,
    summary,
    detail: String(detail || "").slice(0, 12000),
    ...(!isCommand ? { rawDetail: JSON.stringify(args || {}).slice(0, 4000) } : {}),
    ...(previews.length ? { fileWrites: previews } : {}),
    ...(approvalBinding ? { approvalBinding } : {}),
    ...(isCommand ? { commands: batch, ...(patchSha ? { patch_blob_sha: patchSha } : {}), ...(Number.isFinite(timeoutMs ?? pendingAction?.knownParams?.timeoutMs) ? { timeout_ms: timeoutMs ?? pendingAction?.knownParams.timeoutMs } : {}) } : {}),
    riskLevel: isHighImpact ? "high" : "write",
    highImpact: isHighImpact,
    status: "pending",
    createdAt: new Date().toISOString(),
    actions: [
      { id: "approve", label: isHighImpact ? "确认影响并批准" : "批准执行" },
      { id: "reject", label: "拒绝" },
    ],
  };
}

// Resolved cards keep only byte counts and hashes: previews exist
// solely on the pending card, never in history/audit copies.
export function resolveApprovalCard(card, status) {
  if (!card) return null;
  const { fileWrites, detail, rawDetail, ...rest } = card;
  return {
    ...rest,
    status,
    resolvedAt: new Date().toISOString(),
    ...(Array.isArray(fileWrites) && fileWrites.length
      ? { fileWrites: fileWrites.map((w) => ({ path: w.path, bytes: w.bytes, sha256: w.sha256 })) }
      : {}),
    detail: [
      ...(Array.isArray(fileWrites) ? fileWrites.map((w) => "写入文件 " + w.path + "（" + w.bytes + " 字节，SHA-256 " + (w.sha256 || "") + "）") : []),
      ...(Array.isArray(card.commands) ? card.commands : []),
    ].join("\n").slice(0, 2000),
  };
}

// Waiting-period口径 (13:13): pending card intercepts new messages — never queued/appended over the parked turn; approve/reject/stop first, then send.
export function approvalPendingBlock(record, turnId = null) {
  const pending = record?.pendingAction || record?.chatTurn?.pendingAction || null;
  if (!(isApprovalPending(pending) || record?.chatTurn?.state === "awaiting_approval")) return null;
  if (turnId && record?.chatTurn?.turnId === turnId) return null;
  return { error: "approval_pending", message: AWAITING_APPROVAL_REPLY, pendingAction: isApprovalPending(pending) ? pending : null, approvalCard: pending?.approvalCard || null };
}
