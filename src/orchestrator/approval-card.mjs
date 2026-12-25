import { HIGH_IMPACT_WRITE_TOOLS } from "../tools/mcp-catalog.mjs";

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

  if (isCommand) {
    const cmdText = String(command || pendingAction?.knownParams?.command || commands[0] || "").trim();
    title = isHighImpact ? "高风险命令需批准" : "执行命令需批准";
    summary = isHighImpact
      ? "即将执行可能修改代码、文件或线上环境的命令。"
      : "即将执行可能产生修改副作用的命令。";
    detail = cmdText;
  } else {
    const label = WRITE_TOOL_LABELS[toolName] || ("执行写操作：" + toolName);
    title = label;
    if (toolName === "close_pr" && args?.pr_number) {
      summary = "关闭 " + (targetRepo || "当前仓库") + " 的 PR #" + args.pr_number + "（不合并、不删除分支），执行后自动回读状态。";
    } else if (toolName === "merge_pr" && args?.pr_number) {
      summary = "合并 " + (targetRepo || "当前仓库") + " 的 PR #" + args.pr_number + "，执行后自动回读状态。";
    } else if (toolName === "delete_branch" && args?.branch) {
      summary = "删除 " + (targetRepo || "当前仓库") + " 的分支 " + args.branch + "，执行后自动回读确认。";
    } else if (toolName === "delete_file" && args?.path) {
      summary = "删除文件 " + args.path + (args.branch ? "（分支 " + args.branch + "）" : "") + "，执行后自动回读确认。";
    } else {
      summary = "调用写操作工具 " + toolName + (targetRepo ? "（" + targetRepo + "）" : "") + "。";
    }
    detail = JSON.stringify(args || {});
  }

  return {
    cardId: "ac-" + crypto.randomUUID().slice(0, 12),
    actionId: pendingAction?.actionId || "",
    actionType,
    toolName: toolName || (isCommand ? "workspace_exec" : ""),
    repo: targetRepo,
    branch: targetBranch,
    title,
    summary,
    detail: String(detail || "").slice(0, 400),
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
