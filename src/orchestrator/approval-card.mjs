import { HIGH_IMPACT_WRITE_TOOLS } from "../tools/mcp-catalog.mjs";
import { AWAITING_APPROVAL_REPLY, isApprovalPending } from "./pending-action.mjs";
import { humanToolLabel } from "./write-report.mjs";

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
    "文件 " + w.path + "（" + w.bytes + " 字节" + (w.sha256 ? "，内容指纹 SHA-256 " + w.sha256 : "") + "）",
    "内容预览：\n" + w.preview + (w.previewTruncated ? "\n…（预览截断，省略 " + w.omittedChars + " 个字符）" : ""),
  ]);
  // Card body answers three plain questions: what will happen, where
  // it will be written, and what happens after approval. Commands,
  // branch mechanics, byte counts and hashes stay in detail below.
  const where = targetBranch ? "写到任务分支 `" + targetBranch + "`，不会直接改主分支" : "写到当前仓库";
  const after = "你批准后我才会动手；做完会重新打开检查一遍，再把结果告诉你。拒绝的话，什么都不会改。";
  if (isCommand) {
    title = isHighImpact ? "这一步影响比较大，需要你批准" : "需要你批准";
    summary = (writes.length
      ? "我准备新建文件 " + writes.map((w) => "`" + w.path + "`").join("、") + "。"
      : isHighImpact
        ? "我准备做一件可能影响代码、文件或线上环境的事。"
        : "我准备做一件会改动仓库的事。")
      + "\n写到哪：" + where + "。\n批准后会怎样：" + after;
    detail = [
      ...previewLines,
      ...(targetBranch ? ["目标分支 " + targetBranch] : []),
      ...(patchSha ? ["patch_blob_sha: " + patchSha] : []),
      ...batch.map((c, i) => (batch.length > 1 || writes.length ? (i + 1) + ". " : "") + c),
    ].join("\n");
  } else {
    const label = humanToolLabel(toolName);
    title = label;
    let what;
    if (toolName === "close_pr" && args?.pr_number) what = "我准备关闭 PR #" + args.pr_number + "，不合并，也不删除它的分支。";
    else if (toolName === "merge_pr" && args?.pr_number) what = "我准备合并 PR #" + args.pr_number + "。";
    else if (toolName === "delete_branch" && args?.branch) what = "我准备删除分支 `" + args.branch + "`。";
    else if (toolName === "delete_file" && args?.path) what = "我准备删除文件 `" + args.path + "`。";
    else if (previews.length) what = "我准备" + label + " " + previews.map((w) => "`" + w.path + "`").join("、") + "。";
    else what = "我准备" + label + (targetRepo ? "（" + targetRepo + "）" : "") + "。";
    summary = what + "\n写到哪：" + where + "。\n批准后会怎样：" + after;
    detail = previewLines.length
      ? [...previewLines, ...(targetBranch ? ["目标分支 " + targetBranch] : [])].join("\n")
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
      ...(Array.isArray(fileWrites) ? fileWrites.map((w) => "文件 " + w.path + "（" + w.bytes + " 字节，内容指纹 SHA-256 " + (w.sha256 || "") + "）") : []),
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
