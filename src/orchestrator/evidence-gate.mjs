import { taskRecordStub, appendTaskEvents } from "../workflow/task-store.mjs";
import { classifyMcpTool } from "../tools/mcp-catalog.mjs";
import { READBACK_TOOL_MAP, extractReadOutcome, extractTargetMeta, targetsMatch } from "./tool-loop-helpers.mjs";
import { buildFailureReport } from "./write-report.mjs";

const HIGH_IMPACT_WRITES = new Set(Object.keys(READBACK_TOOL_MAP));

/**
 * Retained text-parsing regexes (cannot be replaced by event fields alone because LLM
 * providers emit unstructured prose rather than a mandatory structured claims[] JSON array):
 * 1. SENTENCE_SPLIT_RE / CONJ_SPLIT_RE: separate multiple independent action claims inside one
 *    reply so a single verified write cannot greenlight an unverified second claim in the same turn.
 * 2. NEGATION_OR_PENDING_RE: distinguishes refusal / approval prompts ("未关闭 PR #95")
 *    from completion claims ("已关闭 PR #95") when matching free-form prose to events.
 * 3. ACTION_PATTERNS / PR_STATE_PATTERNS / target extractors: parse asserted action or PR state
 *    ("merged" / "closed" / "open") and target identifier from prose so each claim is verified
 *    individually against structured { tool, toolCallId, target, outcome } events.
 * 4. FALLBACK_COMPLETION_RE: catches unanchored paraphrases ("搞定了") only when a
 *    clause mentions no specific entity AND events show no matching verified write.
 */
const NEGATION_OR_PENDING_RE = /(?:(?:已)?拒绝(?:执行)?|approval_rejected|等待批准|批准卡片|点击.{0,6}批准|请确认|(?:非|不是|并非)(?:关闭|合并)状态|未处于(?:关闭|合并)|尚未(?:执行|关闭|合并|删除|修改|创建|部署|完成|回读)|未(?:执行|关闭|合并|删除|修改|创建|部署|完成|回读)|没有(?:执行|关闭|合并|删除|修改|创建|部署|完成)|无法(?:执行|关闭|合并|删除|修改|创建|部署|完成)|不会(?:执行|关闭|合并|删除|修改|创建|部署)|\b(?:not\s+(?:closed|merged|deleted|removed|executed|modified|updated|deployed|done|completed)|waiting\s+for\s+approval|approval\s+required)\b)/i;
const READBACK_CONFIRM_ONLY_RE = /^(?:并)?(?:已)?回读(?:确认)?|^state\s*=|确认状态(?:为|是)/i;
const FIRST_PERSON_MUTATION_RE = /(?:(?:我已|我已经|已为你|已帮你|替你|帮你|这边已|刚才已).{0,16}(?:关闭|关掉|关了|合并|合入|删除|删掉|清掉|清理|移除|修改|更新|改动|创建|新建|提交|推送|部署|发布|回滚|取消|执行|跑完|处理掉|处理为|搞定)|\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+(?:closed|merged|deleted|removed|cleaned|modified|updated|edited|created|committed|pushed|deployed|reverted|cancelled|executed|ran|finished|completed)\b)/i;
const FALLBACK_COMPLETION_RE = /(?:(?:PR|分支|branch|文件|file|部署|命令|仓库|任务).{0,14}(?:现已|已被|已经|已|处于).{0,10}(?:关闭|关掉|关了|收尾|合并|合入|删除|删掉|清理|移除|修改|更新|提交|推送|创建|部署|发布|回滚|执行|完成|搞定)|(?:已经|现已|已|成功|完成了|搞定了|处理好了).{0,10}(?:关闭|关掉|关了|合并|合入|删除|删掉|清理|移除|修改|更新|提交|推送|创建|部署|发布|回滚|执行|跑完)|(?:分支|PR|文件).{0,10}(?:处理掉|删干净|清干净|改好了|关好了|合好了)|\b(?:pr\s*#?\d+|branch|file|deployment|command)\s+(?:is\s+now|has\s+been|was)\s+(?:closed|merged|deleted|removed|cleaned|modified|updated|created|committed|pushed|deployed|reverted|executed|done)\b)/i;

const EXPLICIT_PR_NUMBER_RE = /(?:PR|pull\s*request)\s*#?\s*(\d{1,7})/i;
const BARE_HASH_NUMBER_RE = /#(\d{1,7})/;
const NON_PR_HASH_RE = /(?:run|工作流|流水线|issue|工单)\s*#?\s*\d{1,20}/gi;
const BRANCH_NAME_RE = /(?:分支|branch)\s*[「`"'“]?([A-Za-z0-9_./-]{2,100})[」`"'”]?/i;
const FILE_PATH_RE = /([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.(?:mjs|js|cjs|ts|tsx|jsx|json|md|yml|yaml|toml|css|html|py|sh|sql))/i;
const RUN_ID_RE = /(?:run|工作流|流水线)\s*#?\s*(\d{4,20})/i;

const PR_STATE_PATTERNS = [
  { state: "merged", re: /(?:(?:已|处于|为|是|完成)?合并(?:状态|态)?|合入|合并关闭|状态\s*[:：为是]?\s*merged|\bmerged\b)/i },
  { state: "closed", re: /(?:(?:已|处于|为|是|完成)?关闭(?:状态|态)?|关掉|关了|关好|处理为关闭态|状态\s*[:：为是]?\s*closed|\bclosed\b)/i },
  { state: "open", re: /(?:开启中|打开状态|处于\s*open|仍为\s*open|状态\s*[:：为是]?\s*open|\bopen\b)/i },
];

const ACTION_PATTERNS = [
  { tool: "merge_pr", re: /(?:合并|合入|合好|\bmerg(?:e|ed)\b)/i, targetKind: "pr" },
  { tool: "close_pr", re: /(?:关闭|关掉|关了|关好|处理为关闭态|\bclos(?:e|ed)\b)/i, targetKind: "pr" },
  { tool: "delete_branch", re: /(?:(?:删除|删掉|清掉|清理|移除|处理掉|删干净|清干净).{0,10}(?:分支|branch)|(?:分支|branch).{0,10}(?:删除|删掉|清掉|清理|移除|处理掉|删干净|清干净)|\b(?:delet(?:e|ed)|remov(?:e|ed)|clean(?:ed)?)\s+(?:the\s+)?branch\b)/i, targetKind: "branch" },
  { tool: "delete_file", re: /(?:(?:删除|删掉|移除).{0,10}(?:文件|file)|(?:文件|file).{0,10}(?:删除|删掉|移除)|\b(?:delet(?:e|ed)|remov(?:e|ed))\s+(?:the\s+)?file\b)/i, targetKind: "file" },
  { tool: "cancel_run", re: /(?:(?:取消|停止|终止).{0,8}(?:run|运行|工作流|流水线)|\bcancell?(?:ed)?\s+(?:the\s+)?run\b)/i, targetKind: "run" },
  { tool: "deploy", re: /(?:部署|发布|回滚|\b(?:deployed|rollback|reverted)\b)/i, targetKind: "none" },
  { tool: "write_file", re: /(?:修改|更新|改动|改好|创建|新建|提交|推送|\b(?:modified|updated|edited|created|committed|pushed)\b)/i, targetKind: "file" },
];

export async function getLatestEventSeq(env, task) {
  if (!env?.TASKS || !task?.taskId || !task?.repo || !task?.userId) return 0;
  try {
    const res = await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task-record/events?after=0");
    if (!res.ok) return 0;
    const data = await res.json();
    const list = Array.isArray(data?.events) ? data.events : [];
    return list.reduce((max, ev) => Math.max(max, Number(ev?.seq) || 0), 0);
  } catch {
    return 0;
  }
}

export async function readPersistedTurnEvents(env, task, afterSeq = 0) {
  if (!env?.TASKS || !task?.taskId || !task?.repo || !task?.userId) return [];
  try {
    const res = await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch(
      "https://task-record/events?after=" + Math.max(0, Number(afterSeq) || 0)
    );
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data?.events) ? data.events : [];
    return list.filter((ev) => (Number(ev?.seq) || 0) > (Number(afterSeq) || 0));
  } catch {
    return [];
  }
}

function eventTarget(data = {}) {
  const changedPaths = Array.isArray(data?.changedPaths) ? data.changedPaths.map(String).filter(Boolean) : [];
  if (data?.target && typeof data.target === "object") {
    const target = extractTargetMeta(data.target);
    return { ...target, path: target.path || changedPaths[0] || null, branch: target.branch || data.branch || null, changedPaths };
  }
  const target = extractTargetMeta(data?.args || {});
  return { ...target, path: target.path || changedPaths[0] || null, branch: target.branch || data?.branch || null, changedPaths };
}

function readOutcomeFromEvent(tool, data = {}, target = {}) {
  const isList = tool === "list_prs" || tool === "list_pull_requests";
  if (tool !== "get_pr" && !isList) return null;
  const raw = data?.outcome && typeof data.outcome === "object"
    ? data.outcome
    : (tool === "get_pr" && (data?.pr_state !== undefined || data?.state !== undefined || data?.merged !== undefined || data?.merged_at !== undefined))
      ? data
      : null;
  if (!raw) return null;
  const parsed = extractReadOutcome(tool, raw, target?.pr_number);
  if (isList) return parsed && Array.isArray(parsed.prs) ? parsed : null;
  return parsed && parsed.pr_state ? parsed : null;
}

export function summarizeExecutionEvidence(events = []) {
  const safeEvents = Array.isArray(events) ? events : [];
  const readTools = [];
  const writeTools = [];
  const failedTools = [];
  const commandExitOk = [];
  const finishedWrites = [];
  const finishedReads = [];

  for (let i = 0; i < safeEvents.length; i += 1) {
    const ev = safeEvents[i];
    const type = ev?.type || "";
    const data = ev?.data || {};
    if (type === "command.finished") {
      if (data.exitCode === 0 && !data.timedOut) {
        commandExitOk.push({ index: i, command: String(data.command || ""), toolCallId: String(data.toolCallId || "") });
      }
      continue;
    }
    if (type !== "tool.call.finished") continue;
    const tool = String(data.tool || "").trim();
    if (!tool) continue;
    const toolCallId = String(data.toolCallId || "").trim();
    const parentToolCallId = String(data.parentToolCallId || "").trim();
    const target = eventTarget(data);
    if (!data.ok) {
      failedTools.push({ index: i, tool, toolCallId, target, error: String(data.error || "failed") });
      continue;
    }
    if (tool === "workspace_exec") {
      if (data.readOnly === true) {
        readTools.push(tool);
        finishedReads.push({ index: i, tool, toolCallId, parentToolCallId, target, outcome: null });
      } else {
        writeTools.push(tool);
        finishedWrites.push({ index: i, tool, toolCallId, target, changedPaths: target.changedPaths || [], verified: data.verified === true });
      }
      continue;
    }
    const cls = classifyMcpTool(tool);
    if (cls === "write_gated") {
      writeTools.push(tool);
      finishedWrites.push({ index: i, tool, toolCallId, target, changedPaths: target.changedPaths || [], verified: data.verified === true });
    } else if (cls === "read") {
      const outcome = readOutcomeFromEvent(tool, data, target);
      readTools.push(tool);
      finishedReads.push({ index: i, tool, toolCallId, parentToolCallId, target, outcome });
    }
  }

  // Strictly correlate each high-impact write to a successful readback event matching:
  // (1) expected READBACK_TOOL_MAP tool, (2) occurring after the write,
  // (3) parentToolCallId === write.toolCallId, (4) matching target parameters,
  // and (5) when outcome is present, confirming compatible state (not still open/unmerged).
  const verifiedWrites = [];
  const unverifiedWrites = [];
  for (const w of finishedWrites) {
    if (!HIGH_IMPACT_WRITES.has(w.tool)) {
      verifiedWrites.push({ ...w, verifyCallId: null });
      continue;
    }
    const expectedVerifyTool = READBACK_TOOL_MAP[w.tool];
    // Parent linkage proves the readback belongs to this write; the
    // single finished event now lands after verification, so index
    // order no longer separates write from readback.
    const matchedRead = finishedReads.find((r) => (
      r.tool === expectedVerifyTool
      && Boolean(w.toolCallId)
      && r.parentToolCallId === w.toolCallId
      && targetsMatch(w.tool, w.target, r.target)
    ));
    if (matchedRead) {
      const badPrReadback = matchedRead.tool === "get_pr" && matchedRead.outcome?.pr_state && (
        (w.tool === "close_pr" && matchedRead.outcome.pr_state === "open")
        || (w.tool === "merge_pr" && matchedRead.outcome.pr_state !== "merged" && !matchedRead.outcome.merged)
      );
      if (badPrReadback) {
        unverifiedWrites.push({ ...w, mismatchReason: "readback_outcome_mismatch", readbackOutcome: matchedRead.outcome });
      } else {
        verifiedWrites.push({ ...w, verifyCallId: matchedRead.toolCallId, readbackOutcome: matchedRead.outcome || null });
      }
    } else {
      const hasWrongTargetRead = finishedReads.some((r) => r.tool === expectedVerifyTool && r.parentToolCallId === w.toolCallId);
      const hasUnlinkedRead = finishedReads.some((r) => r.tool === expectedVerifyTool && targetsMatch(w.tool, w.target, r.target));
      const mismatchReason = hasWrongTargetRead ? "readback_target_mismatch" : (hasUnlinkedRead ? "readback_tool_call_id_mismatch" : "missing_readback_event");
      unverifiedWrites.push({ ...w, mismatchReason });
    }
  }

  const hasSuccessfulWrite = finishedWrites.length > 0;
  const hasVerifiedWrite = verifiedWrites.length > 0 && unverifiedWrites.length === 0;
  const hasSuccessfulRead = readTools.length > 0;
  const hasSuccessfulCommand = commandExitOk.length > 0;
  const hasAnyExecution = hasSuccessfulWrite || hasSuccessfulRead || hasSuccessfulCommand;

  return {
    hasSuccessfulWrite,
    hasVerifiedWrite,
    hasSuccessfulRead,
    hasSuccessfulCommand,
    hasAnyExecution,
    readTools: [...new Set(readTools)],
    writeTools: [...new Set(writeTools)],
    verifiedWriteTools: [...new Set(verifiedWrites.map((w) => w.tool))],
    unverifiedWriteTools: [...new Set(unverifiedWrites.map((w) => w.tool))],
    verifiedWrites,
    unverifiedWrites,
    finishedReads,
    failedTools,
    commandCount: commandExitOk.length,
    eventCount: safeEvents.length,
  };
}

function extractBranchTarget(clause) {
  const m = clause.match(BRANCH_NAME_RE);
  if (!m) return null;
  const token = String(m[1] || "").trim().replace(/[.,;:!?)]+$/, "");
  if (!token || /^(?:已|已经|被|把|的|那边|我|均|都|状态|为|是|清理|删除|删掉|移除|搞定|处理)$/.test(token)) return null;
  if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(token)) return null;
  return token;
}

function detectPrState(actionText) {
  for (const spec of PR_STATE_PATTERNS) {
    if (spec.re.test(actionText)) return spec.state;
  }
  return null;
}

function prClaimToolForState(state) {
  if (state === "merged") return "merge_pr";
  if (state === "closed") return "close_pr";
  if (state === "open") return "pr_state_open";
  return null;
}

const QUOTED_SPAN_RE = /「[^」]*」|“[^”]*”|`[^`]*`|"[^"]*"/g;
const COMPLETION_POLARITY_RE = /(?:已|已经|现已|已被|成功|完成|搞定|处理好|处理掉|处理为|删干净|清干净|改好|关好|合好|掉|了|完|\b(?:have|has|'ve|was|were|is\s+now|just|already)\b)/i;
const READ_ONLY_STATUS_RE = /(?:状态\s*[:：]|状态(?:为|是)|当前状态|state\s*[:=])/i;
const METADATA_LINE_RE = /^(?:标题|title|链接|url|link|作者|author|分支|branch|head|base|sha|commit)\s*[:：]/i;
const QUESTION_OR_PROGRESS_RE = /(?:[？?]\s*$|你指的是|请问|是否|如果|若|假如|假设|吗$|(?:正在|将要|准备|随后|计划|下一步)(?:.{0,12})|\b(?:if|whether)\b)/i;

const SENTENCE_SPLIT_RE = /[。！？!?\n；;]+/;
const CONJ_SPLIT_RE = /[，,]+|\s*(?:同时|并且|并已|而且|以及|顺便|另外|再者)\s*|\s*(?<!合)并(?=(?:关闭|关掉|关了|合并|合入|删除|删掉|清理|移除|修改|更新|改动|创建|新建|提交|推送|部署|发布|回滚|取消|执行|跑完))|\s+(?:also|and\s+(?:then\s+)?(?:i(?:'ve|\s+have)?\s+)?(?=(?:closed|merged|deleted|removed|cleaned|modified|updated|edited|created|committed|pushed|deployed|reverted|cancelled|executed|ran)))\s*/i;

export function extractActionClaims(reply) {
  const text = String(reply || "").trim();
  if (!text) return [];
  const sentences = text.split(SENTENCE_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
  const claims = [];
  for (const sentence of sentences) {
    if (METADATA_LINE_RE.test(sentence)) continue;
    const clauses = sentence.split(CONJ_SPLIT_RE).map((c) => c.trim()).filter(Boolean);
    let prevCompleted = false;
    let sentencePrNumber = null;
    for (const clause of clauses) {
      const explicitMatch = clause.match(EXPLICIT_PR_NUMBER_RE) || clause.replace(NON_PR_HASH_RE, " ").match(BARE_HASH_NUMBER_RE);
      const explicitPr = Number(explicitMatch?.[1] || 0);
      const clausePr = Number.isInteger(explicitPr) && explicitPr > 0 ? explicitPr : null;
      if (clausePr) sentencePrNumber = clausePr;

      if (NEGATION_OR_PENDING_RE.test(clause)) { prevCompleted = false; continue; }
      const hasFirstPerson = FIRST_PERSON_MUTATION_RE.test(clause);
      if (!hasFirstPerson && QUESTION_OR_PROGRESS_RE.test(clause)) { prevCompleted = false; continue; }

      // Strip quoted titles/labels before matching verbs/states, while keeping clause for targets.
      const actionText = clause.replace(QUOTED_SPAN_RE, " ");
      const assertedPrState = detectPrState(actionText);
      const effectivePr = clausePr || sentencePrNumber;
      const nonPrContext = Boolean(extractBranchTarget(clause) || clause.match(FILE_PATH_RE) || clause.match(RUN_ID_RE));

      if (!hasFirstPerson && READ_ONLY_STATUS_RE.test(clause)) {
        if (assertedPrState && effectivePr && (!nonPrContext || clausePr)) {
          claims.push({ tool: prClaimToolForState(assertedPrState), target: { pr_number: effectivePr }, clause, firstPerson: false, statusOnly: true, assertedState: assertedPrState });
        }
        prevCompleted = false;
        continue;
      }
      if (READBACK_CONFIRM_ONLY_RE.test(clause)) {
        if (!hasFirstPerson && assertedPrState && effectivePr) {
          claims.push({ tool: prClaimToolForState(assertedPrState), target: { pr_number: effectivePr }, clause, firstPerson: false, statusOnly: true, assertedState: assertedPrState });
        }
        continue;
      }

      const ownCompletion = hasFirstPerson || COMPLETION_POLARITY_RE.test(actionText);
      const hasCompletion = ownCompletion || prevCompleted;
      const hasExplicitPrState = Boolean(assertedPrState && clausePr);
      if (!hasCompletion && !hasExplicitPrState) continue;
      prevCompleted = hasCompletion;

      let matchedSpecific = false;
      for (const spec of ACTION_PATTERNS) {
        if (!spec.re.test(actionText)) continue;
        let target = null;
        if (spec.targetKind === "pr") target = effectivePr ? { pr_number: effectivePr } : null;
        else if (spec.targetKind === "branch") { const b = extractBranchTarget(clause); target = b ? { branch: b } : null; }
        else if (spec.targetKind === "file") { const f = clause.match(FILE_PATH_RE); target = f?.[1] ? { path: f[1].replace(/^\/+/, "") } : null; }
        else if (spec.targetKind === "run") { const r = clause.match(RUN_ID_RE); const id = Number(r?.[1] || 0); target = Number.isInteger(id) && id > 0 ? { run_id: id } : null; }
        const defaultPrState = spec.tool === "merge_pr" ? "merged" : spec.tool === "close_pr" ? "closed" : null;
        claims.push({ tool: spec.tool, target, clause, firstPerson: hasFirstPerson, assertedState: spec.targetKind === "pr" ? (assertedPrState || defaultPrState) : null });
        matchedSpecific = true;
        break;
      }
      if (!matchedSpecific && assertedPrState && effectivePr && (!nonPrContext || clausePr)) {
        claims.push({ tool: prClaimToolForState(assertedPrState), target: { pr_number: effectivePr }, clause, firstPerson: hasFirstPerson, statusOnly: assertedPrState === "open" || !hasCompletion, assertedState: assertedPrState });
        matchedSpecific = true;
      }
      if (!matchedSpecific && (hasFirstPerson || FALLBACK_COMPLETION_RE.test(actionText))) {
        claims.push({ tool: "generic_write", target: null, clause, firstPerson: hasFirstPerson, assertedState: null });
      }
    }
  }
  return claims;
}

function writeMatchesClaim(writeRecord, claim) {
  if (claim.tool === "pr_state_open") return false;
  if (claim.tool === "generic_write") return true;
  if (claim.tool === "write_file") {
    if (!["write_file", "create_or_update_file", "push_files", "update_file", "commit_files", "workspace_exec"].includes(writeRecord.tool)) return false;
    return !claim.target?.path || writeRecord.target?.path === claim.target.path
      || (writeRecord.changedPaths || []).includes(claim.target.path);
  }
  if (claim.tool === "deploy") {
    return ["deploy", "deploy_worker", "rollback", "workspace_exec"].includes(writeRecord.tool);
  }
  if (writeRecord.tool !== claim.tool) return false;
  if (claim.target?.pr_number) return writeRecord.target?.pr_number === claim.target.pr_number;
  if (claim.target?.branch) return writeRecord.target?.branch === claim.target.branch;
  if (claim.target?.path) return writeRecord.target?.path === claim.target.path;
  if (claim.target?.run_id) return writeRecord.target?.run_id === claim.target.run_id;
  return true;
}

function checkPrStateCompat(actual, mergedFlag, asserted, prNumber) {
  const merged = Boolean(mergedFlag || actual === "merged");
  const compatible = asserted === "merged"
    ? (actual === "merged" || merged)
    : asserted === "closed"
      ? (actual === "closed" || actual === "merged" || merged)
      : (actual === "open" && !merged);
  if (compatible) return { grounded: true, reason: null };
  return { grounded: false, reason: "read_outcome_mismatch", prNumber, actualState: actual, expectedState: asserted };
}

function evaluateReadOutcomeForClaim(finishedReads, claim) {
  if (claim.firstPerson) return { grounded: false, reason: null };
  if (claim.tool !== "close_pr" && claim.tool !== "merge_pr" && claim.tool !== "pr_state_open") {
    return { grounded: false, reason: null };
  }
  const asserted = claim.assertedState || (claim.tool === "merge_pr" ? "merged" : claim.tool === "close_pr" ? "closed" : "open");
  const prNum = claim.target?.pr_number || null;
  if (!prNum) {
    const anyPrReads = finishedReads.filter((r) => r.tool === "get_pr");
    const latestAny = anyPrReads[anyPrReads.length - 1];
    if (latestAny?.outcome?.pr_state) {
      const verdict = checkPrStateCompat(latestAny.outcome.pr_state, latestAny.outcome.merged, asserted, latestAny.target?.pr_number || null);
      if (!verdict.grounded) return verdict;
    }
    return { grounded: false, reason: anyPrReads.length > 0 ? "missing_read_outcome_evidence" : null, prNumber: null, expectedState: asserted };
  }
  const matchingReads = finishedReads.filter((r) => r.tool === "get_pr" && r.target?.pr_number === prNum);
  const latestRead = matchingReads[matchingReads.length - 1];
  if (latestRead) {
    if (!latestRead.outcome?.pr_state) return { grounded: false, reason: "missing_read_outcome_evidence", prNumber: prNum, expectedState: asserted };
    return checkPrStateCompat(latestRead.outcome.pr_state, latestRead.outcome.merged, asserted, prNum);
  }
  const listReads = finishedReads.filter((r) => r.tool === "list_prs" || r.tool === "list_pull_requests");
  for (let i = listReads.length - 1; i >= 0; i -= 1) {
    const found = listReads[i]?.outcome?.prs?.find((p) => Number(p?.pr_number) === prNum && p?.pr_state);
    if (found) return checkPrStateCompat(found.pr_state, found.merged, asserted, prNum);
  }
  const missingReason = (claim.statusOnly && finishedReads.length > 0) || listReads.length > 0 ? "missing_read_outcome_evidence" : null;
  return { grounded: false, reason: missingReason, prNumber: prNum, expectedState: asserted };
}

function formatClaimLabel(claim) {
  if (claim.target?.pr_number) return `${claim.tool} #${claim.target.pr_number}`;
  if (claim.target?.branch) return `${claim.tool} ${claim.target.branch}`;
  if (claim.target?.path) return `${claim.tool} ${claim.target.path}`;
  if (claim.target?.run_id) return `${claim.tool} run #${claim.target.run_id}`;
  return claim.tool;
}

export function evaluateClaimAgainstEvidence(reply, evidence) {
  const text = String(reply || "").trim();
  if (!text) return { blocked: false, reason: null, message: "" };
  const verifiedWrites = Array.isArray(evidence?.verifiedWrites) ? evidence.verifiedWrites : [];
  const unverifiedWrites = Array.isArray(evidence?.unverifiedWrites) ? evidence.unverifiedWrites : [];
  const finishedReads = Array.isArray(evidence?.finishedReads) ? evidence.finishedReads : [];
  const claims = extractActionClaims(text);

  if (unverifiedWrites.length > 0 && claims.length > 0) {
    for (const claim of claims) {
      const matched = unverifiedWrites.find((w) => writeMatchesClaim(w, claim));
      if (!matched) continue;
      const detail = matched.mismatchReason === "readback_target_mismatch"
        ? "回读目标参数与写操作不一致"
        : matched.mismatchReason === "readback_tool_call_id_mismatch"
          ? "回读事件缺少或未匹配写操作的 toolCallId"
          : matched.mismatchReason === "readback_outcome_mismatch"
            ? "回读结果状态与写操作预期不一致"
            : "缺少对应的成功回读验证事件";
      return {
        blocked: true,
        reason: matched.mismatchReason === "missing_readback_event" ? "missing_write_readback_event" : matched.mismatchReason,
        message: "服务端拦截（" + detail + "）：写操作「" + formatClaimLabel(claim) + "」未通过关联回读校验，不能确认操作已完成。",
      };
    }
  }

  let firstReadMismatch = null;
  let firstMissingReadOutcome = null;
  // Read-grounded description: a summary of file contents the model
  // actually read this turn ("PR #113 已合并" inside a docs summary)
  // is description, not a claim that this turn performed the write.
  // First-person mutation claims still require write evidence.
  const fileReadGrounded = finishedReads.some((r) => ["get_file", "get_file_range", "list_directory", "read_file"].includes(r.tool));
  const unverifiedClaims = claims.filter((claim) => {
    if (!claim.firstPerson && fileReadGrounded && verifiedWrites.length === 0) return false;
    if (verifiedWrites.some((w) => writeMatchesClaim(w, claim))) return false;
    const readVerdict = evaluateReadOutcomeForClaim(finishedReads, claim);
    if (readVerdict.grounded) return false;
    if (readVerdict.reason === "read_outcome_mismatch" && !firstReadMismatch) firstReadMismatch = { claim, ...readVerdict };
    if (readVerdict.reason === "missing_read_outcome_evidence" && !firstMissingReadOutcome) firstMissingReadOutcome = { claim, ...readVerdict };
    if (claim.tool === "generic_write" && evidence?.hasSuccessfulCommand && !evidence?.hasSuccessfulWrite) {
      return /(?:关闭|关掉|合并|合入|删除|删掉|清理|移除|修改|更新|提交|推送|创建|部署|发布|回滚|\b(?:closed|merged|deleted|removed|modified|updated|committed|pushed|deployed|reverted)\b)/i.test(claim.clause);
    }
    return true;
  });

  if (unverifiedClaims.length > 0) {
    if (firstReadMismatch) {
      const prLabel = firstReadMismatch.prNumber ? `PR #${firstReadMismatch.prNumber}` : formatClaimLabel(firstReadMismatch.claim);
      return {
        blocked: true,
        reason: "read_outcome_mismatch",
        message: `服务端拦截（结果状态不一致）：${prLabel} 查询实际结果为 ${firstReadMismatch.actualState}，不能声称其为 ${firstReadMismatch.expectedState}。`,
      };
    }
    if (firstMissingReadOutcome && unverifiedClaims.every((c) => c.tool === "close_pr" || c.tool === "merge_pr" || c.tool === "pr_state_open")) {
      const prLabel = firstMissingReadOutcome.prNumber ? `PR #${firstMissingReadOutcome.prNumber}` : formatClaimLabel(firstMissingReadOutcome.claim);
      return {
        blocked: true,
        reason: "missing_read_outcome_evidence",
        message: `服务端拦截（只读事件缺少结果状态）：${prLabel} 的只读查询事件未记录结果状态（outcome），不能仅凭查询动作声称其为 ${firstMissingReadOutcome.expectedState}。`,
      };
    }
    const labels = unverifiedClaims.map(formatClaimLabel);
    if (!evidence?.hasAnyExecution) {
      return {
        blocked: true,
        reason: "no_tool_execution_event",
        message: "服务端拦截（无执行证据）：本次对话没有任何工具执行完成事件（tool.call.finished），不能声称操作已完成（未验证声称：" + labels.join("、") + "）。",
      };
    }
    if (!evidence?.hasSuccessfulRead && evidence?.hasSuccessfulCommand && verifiedWrites.length === 0) {
      return {
        blocked: true,
        reason: "command_cannot_prove_repo_mutation",
        message: "服务端拦截（无写操作事件）：仅检测到只读命令输出事件，没有写操作执行与回读验证事件（未验证声称：" + labels.join("、") + "）。",
      };
    }
    return {
      blocked: true,
      reason: verifiedWrites.length > 0 ? "unverified_additional_claim" : "no_write_execution_event",
      message: "服务端拦截（逐项证据不足）：以下声称没有对应的已验证工具执行与回读事件：" + labels.join("、") + "。",
    };
  }
  return { blocked: false, reason: null, message: "" };
}

export async function enforceExecutionEvidence({ env, task, reply, afterSeq = 0, events = null }) {
  const turnEvents = Array.isArray(events) ? events : await readPersistedTurnEvents(env, task, afterSeq);
  const evidence = summarizeExecutionEvidence(turnEvents);
  const verdict = evaluateClaimAgainstEvidence(reply, evidence);
  if (verdict.blocked) {
    if (env?.TASKS && task?.taskId && task?.repo && task?.userId) {
      await appendTaskEvents(env, task, [{
        type: "stream.warning",
        data: {
          code: "unverified_action_claim_blocked",
          reason: verdict.reason,
          message: verdict.message,
          eventCount: evidence.eventCount,
          hasAnyExecution: evidence.hasAnyExecution,
          hasSuccessfulWrite: evidence.hasSuccessfulWrite,
          hasVerifiedWrite: evidence.hasVerifiedWrite,
        },
      }]).catch(() => {});
    }
    // Internal intercept detail stays in the stream.warning event
    // above (summary/log); the user-facing reply is plain human copy.
    return { blocked: true, reply: buildFailureReport({ what: "这一步还没真正执行，我先停在这里。", repoChanged: false, next: "你确认后我再继续；也可以把要求再发一次。" }), reason: verdict.reason, detail: verdict.message, evidence };
  }
  return { blocked: false, reply: String(reply || "").trim(), reason: null, evidence };
}
