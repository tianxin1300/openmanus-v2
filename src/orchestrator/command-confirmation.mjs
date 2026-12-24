const EXPLAIN_RE = /^(?:解释|说明|解释一下|说明一下|什么意思|讲讲|它有什么作用|作用是什么)[！!。.\s？?]*$/u;
const EXECUTE_RE = /^(?:执行|运行|跑一下|执行它|运行它|确认执行|确认|好的执行|就执行|确定执行|好)[！!。.\s]*$/u;
const DANGEROUS_RE = /(?:wrangler\s+(?:deploy|rollback|delete)|\brollback\b|\brm\s+-rf\b|\brm\b|\bgit\s+push\b|\bgit\s+reset\s+--hard\b|\bterraform\s+destroy\b|\bkubectl\s+delete\b|\bdrop\s+table\b|\bdelete\s+from\b)/i;

export function isCommandExplainIntent(message) {
  return EXPLAIN_RE.test(String(message || "").trim());
}

export function isCommandExecuteIntent(message) {
  return EXECUTE_RE.test(String(message || "").trim());
}

export function commandNeedsImpactConfirmation(command) {
  return DANGEROUS_RE.test(String(command || ""));
}

export function buildCommandConfirmationQuestion(command, repo, branch) {
  const scope = "目标仓库「" + (repo || "当前仓库未选定") + "」" + (branch ? "、分支「" + branch + "」" : "");
  if (/wrangler\s+deploy/i.test(command)) {
    return "这条命令会把 Worker 部署到生产环境，影响范围是" + scope + "。你希望我先解释命令，还是确认改走应用内生产部署队列？";
  }
  if (commandNeedsImpactConfirmation(command)) {
    return "这条命令可能删除、覆盖或回滚代码与资源，影响范围是" + scope + "；具体对象取决于命令参数。你希望我先解释，还是先核对影响范围？在确认前不会执行。";
  }
  return "你贴的是命令：「" + String(command || "").slice(0, 180) + "」。你希望我先解释它的作用，还是确认后执行？在确认前不会运行，也不会把它改写成脚本文件。";
}

export function buildCommandExecutionUnavailableReply(command, repo, branch) {
  if (/wrangler\s+deploy/i.test(command)) {
    return "我没有直接运行这条 wrangler 命令，也没有触发部署。生产部署请使用应用内手动部署入口；它会进入与 main 自动部署相同的生产队列，并回报生产版本。";
  }
  if (commandNeedsImpactConfirmation(command)) {
    return "我没有执行这条命令。当前应用没有通用终端执行通道；这条命令涉及删除、覆盖或回滚，目标范围是仓库「" + (repo || "未选定") + "」" + (branch ? "的分支「" + branch + "」" : "") + "。如需改动仓库文件，请明确给出文件路径并走任务验证与审批流程。";
  }
  return "我没有运行这条命令。当前应用没有通用终端执行通道，因此不会伪称命令已执行；我可以解释命令，或通过现有仓库与 CI 功能完成明确的文件改动和验证。";
}
