const EXPLAIN_RE = /^(?:解释|说明|解释一下|说明一下|什么意思|讲讲|它有什么作用|作用是什么)[！!。.\s？?]*$/u;
const EXECUTE_RE = /^(?:执行|运行|跑一下|执行它|运行它|确认执行|确认改走应用内生产部署队列|确认影响并执行|我确认影响并执行|二次确认执行|确认|好的执行|就执行|确定执行|好)[！!。.\s]*$/u;
const DANGEROUS_RE = /(?:wrangler\s+(?:deploy|rollback|delete)|\brollback\b|\brm\s+-rf\b|\brm\b|\bmv\b|\bcp\b|\bgit\s+push\b|\bgit\s+reset\s+--hard\b|\bterraform\s+destroy\b|\bkubectl\s+delete\b|\bdrop\s+table\b|\bdelete\s+from\b)/i;

export function isCommandExplainIntent(message) {
  return EXPLAIN_RE.test(String(message || "").trim());
}

export function isCommandExecuteIntent(message) {
  return EXECUTE_RE.test(String(message || "").trim());
}

export function commandNeedsImpactConfirmation(command) {
  if (isDryRunCommand(command)) return false;
  return DANGEROUS_RE.test(String(command || ""));
}

export function isExplicitHighImpactConfirmation(message) {
  return /^(?:确认影响并执行|我确认影响并执行|二次确认执行)$/u.test(String(message || "").trim());
}

export function extractRollbackVersionId(command) {
  const text = String(command || "");
  if (!/\bwrangler\s+rollback\b/i.test(text)) return null;
  const tail = text.slice(text.toLowerCase().indexOf("rollback") + "rollback".length);
  return tail.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i)?.[0] || null;
}

export function isDryRunCommand(command) {
  const text = String(command || "");
  return /\bwrangler(?:@4)?\s+deploy\b/i.test(text) && /(?:^|\s)--dry-run(?:\s|$)/i.test(text);
}

export function isDeploymentCommand(command) {
  const text = String(command || "");
  if (isDryRunCommand(text)) return false;
  return /\bwrangler\s+(?:deploy|rollback)\b|\brollback\b/i.test(text);
}

export function buildCommandConfirmationQuestion(command, repo, branch) {
  const scope = "目标仓库「" + (repo || "当前仓库未选定") + "」" + (branch ? "、分支「" + branch + "」" : "");
  if (isDryRunCommand(command)) return "这条命令包含 --dry-run，是部署预演，不会触发实际部署或改变线上流量。确认后只会在任务工作区终端运行预演；也可以先让我解释。";
  if (/wrangler\s+deploy/i.test(command)) {
    return "这条命令会把 Worker 部署到生产环境，影响范围是" + scope + "。你可以先让我解释，或回复「执行」进入二次确认；确认后才会交给应用内生产部署队列。";
  }
  if (commandNeedsImpactConfirmation(command)) {
    return "这条命令可能删除、覆盖或回滚代码与资源，影响范围是" + scope + "；具体对象取决于命令参数。你可以先让我解释，或回复「执行」进入二次确认；在二次确认前不会运行。";
  }
  return "你贴的是命令：「" + String(command || "").slice(0, 180) + "」。你希望我先解释它的作用，还是确认后执行？在确认前不会运行，也不会把它改写成脚本文件。";
}

// Batch forms: high-impact and deployment classification look at every
// command in the batch, never only the first.
export function commandBatchNeedsImpactConfirmation(commands) {
  return (Array.isArray(commands) ? commands : []).some((command) => commandNeedsImpactConfirmation(command));
}

export function batchHasDeploymentCommand(commands) {
  return (Array.isArray(commands) ? commands : []).some((command) => isDeploymentCommand(command));
}
