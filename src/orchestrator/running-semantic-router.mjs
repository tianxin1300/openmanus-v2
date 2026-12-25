// Minimal approval-decision helper kept after removing legacy semantic router scoring code.
const APPROVE_DECISION_RE = /^(?:批准|同意|确认|执行|运行|跑一下|确认执行|确认影响并执行|我确认影响并执行|二次确认执行|通过|好的执行|就执行|确定执行|好|approve|confirm|yes|ok)[！!。.\s]*$/i;
const REJECT_DECISION_RE = /^(?:拒绝|不同意|驳回|不批准|先不执行|不要执行|不同意执行|reject|deny|no)[！!。.\s]*$/i;

export function inferApprovalDecision(message) {
  const text = String(message || "").trim();
  if (REJECT_DECISION_RE.test(text)) return "reject";
  if (APPROVE_DECISION_RE.test(text)) return "approve";
  if (/(?:拒绝|不同意|驳回|不批准|不要执行|先不执行)/u.test(text)) return "reject";
  if (/(?:批准|同意|确认执行|确认影响并执行)/u.test(text)) return "approve";
  return null;
}
