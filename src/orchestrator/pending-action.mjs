import { getPullRequestInfo, listPullRequestFiles } from "../tools/github.mjs";
import { extractPrNumberHint } from "./continuity.mjs";
import { commandNeedsImpactConfirmation, isCommandExecuteIntent, isCommandExplainIntent, isDeploymentCommand, isExplicitHighImpactConfirmation } from "./command-confirmation.mjs";
const CODE_FILE_EXT_RE = "(?:md|markdown|mdx|txt|mjs|js|cjs|ts|tsx|jsx|json|yml|yaml|toml|html|css|sh|py|sql)";
const GITHUB_PR_URL_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,6})(?:[/?#][^\s]*)?/gi;
const REL_PR_URL_RE = /(?:^|[\s(])\/?pull\/(\d{1,6})\b/i;
export function looksLikeDeleteIntent(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (/不要删|别删|别删除|无需删|不用删|怎么删|如何删|为什么删|删除了吗|有没有删|是否删除/.test(s)) return false;
  return /删掉|删除|移除|去掉|清掉|干掉|抹掉|\bdelete\b|\bremove\b|\brm\b/i.test(s);
}
export function looksLikeCreateIntent(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return /新建|创建|生成|编写|撰写|写一篇|添加|新增|\bcreate\b|\badd\b|\bnew\b/i.test(s);
}
export function looksLikeModifyIntent(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return /修改|更新|编辑|替换|补充|重写|改一下|覆盖|\bupdate\b|\bedit\b|\bmodify\b|\bpatch\b|\breplace\b/i.test(s);
}
export function looksLikeCancelIntent(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return /^(?:算了|取消|不要了|不用了|先不|不删了|不改了|停止|终止|放弃|cancel|never\s*mind|abort|stop)[！!。.\s]*$/i.test(s)
    || /算了不用|取消这个操作|取消待办/.test(s);
}
export function looksLikeConfirmIntent(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return /^(?:好|好的|是|是的|对|对的|确定|确认|行|可以|就这个|就是这个|就它|删吧|删掉吧|执行|继续|没问题|yes|ok|okay|confirm|yep|y)[！!。.\s]*$/i.test(s);
}
export function extractPrReferences(text, defaultRepo = "", associatedPrNumbers = []) {
  const s = String(text || "");
  const prNumbers = [];
  let explicitRepo = null;
  const seen = new Set();
  const pushNum = (raw) => {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      prNumbers.push(n);
    }
  };
  for (const m of s.matchAll(GITHUB_PR_URL_RE)) {
    if (!explicitRepo && m[1]) explicitRepo = m[1];
    pushNum(m[2]);
  }
  const rel = s.match(REL_PR_URL_RE);
  if (rel) pushNum(rel[1]);
  const hinted = extractPrNumberHint(s, associatedPrNumbers);
  if (hinted) pushNum(hinted);
  return {
    explicitRepo: explicitRepo && defaultRepo && explicitRepo.toLowerCase() === defaultRepo.toLowerCase() ? defaultRepo : explicitRepo,
    prNumbers,
  };
}
export function extractExplicitPathsFromText(text, candidateFiles = []) {
  const cleaned = String(text || "").replace(/https?:\/\/\S+/gi, " ").trim();
  if (!cleaned) return [];
  const matched = [];
  const seen = new Set();
  const pushPath = (p) => {
    const val = String(p || "").trim().replace(/^`+|`+$/g, "").replace(/^[「"'（(]+|[」"')）。，,！!？?]+$/g, "");
    if (!val || seen.has(val)) return;
    seen.add(val);
    matched.push(val);
  };
  const candidates = (Array.isArray(candidateFiles) ? candidateFiles : [])
    .map((f) => (typeof f === "string" ? f : f?.path))
    .filter(Boolean);
  for (const full of candidates) {
    if (cleaned.includes(full)) pushPath(full);
  }
  if (!matched.length && candidates.length) {
    const byBase = new Map();
    for (const full of candidates) {
      const base = full.split("/").pop();
      if (!byBase.has(base)) byBase.set(base, []);
      byBase.get(base).push(full);
    }
    for (const [base, paths] of byBase.entries()) {
      if (base && paths.length === 1 && cleaned.includes(base)) pushPath(paths[0]);
    }
  }
  if (!matched.length) {
    const re = new RegExp(`(?:^|[\\s「"'(\`])([A-Za-z0-9_.-]+(?:\\/[A-Za-z0-9_.-]+)*\\.${CODE_FILE_EXT_RE})(?=$|[\\s」"')\`。,，！!？?])`, "gi");
    for (const m of cleaned.matchAll(re)) pushPath(m[1]);
  }
  return matched;
}
export async function resolvePrTargetContext({ env, repo, prNumbers = [], scope = {}, continuity = null }) {
  const list = (Array.isArray(prNumbers) ? prNumbers : []).filter((n) => Number.isInteger(n) && n > 0).slice(0, 3);
  if (!list.length || !repo) return null;
  const resolvedPrs = await Promise.all(list.map(async (prNum) => {
    const [info, rawFiles] = await Promise.all([
      getPullRequestInfo(env, repo, prNum, scope).catch(() => null),
      listPullRequestFiles(env, repo, prNum, scope).catch(() => []),
    ]);
    let files = rawFiles;
    const knownPr = (continuity?.associatedPrs || []).find((p) => Number(p?.number) === prNum) || null;
    if (!files.length && Array.isArray(continuity?.inheritDiff) && continuity.inheritDiff.length) {
      const samePrFiles = continuity.inheritDiff.filter((d) => !d?.prNumber || Number(d.prNumber) === prNum).map((d) => d.path);
      if (samePrFiles.length) files = samePrFiles;
      else if (knownPr) files = continuity.inheritDiff.map((d) => d.path);
    }
    const merged = Boolean(info?.merged || info?.merged_at || knownPr?.merged);
    const branch = merged ? "main" : (info?.head?.ref || knownPr?.branch || (continuity?.boundPr?.number === prNum ? continuity?.boundBranch : null) || null);
    return {
      number: prNum,
      url: info?.html_url || knownPr?.url || null,
      merged,
      branch,
      mergeSha: info?.merge_commit_sha || (merged ? continuity?.mergedFromSha || null : null),
      files,
    };
  }));
  const fileMap = new Map();
  for (const prObj of resolvedPrs) {
    for (const f of prObj.files) {
      if (!f || fileMap.has(f)) continue;
      fileMap.set(f, { path: f, status: "modified", prNumber: prObj.number, branch: prObj.branch, merged: prObj.merged });
    }
  }
  const primary = resolvedPrs[0] || null;
  return {
    pr: primary ? { number: primary.number, url: primary.url, merged: primary.merged } : null,
    branch: primary?.branch || null,
    merged: Boolean(primary?.merged),
    mergeSha: primary?.mergeSha || null,
    files: [...fileMap.values()],
    resolvedPrs,
  };
}

export function normalizeCandidateFiles(continuity, resolvedPrCtx) {
  const map = new Map();
  for (const f of resolvedPrCtx?.files || []) {
    if (f?.path && !map.has(f.path)) map.set(f.path, f);
  }
  if (!map.size) {
    for (const f of continuity?.inheritDiff || []) {
      if (f?.path && !map.has(f.path)) {
        map.set(f.path, { path: f.path, status: f.status || "modified", prNumber: f.prNumber || continuity?.boundPr?.number || null, branch: f.branch || continuity?.boundBranch || null });
      }
    }
  }
  return [...map.values()];
}

export function inferActionType(text, fallback = "modify_file") {
  if (looksLikeDeleteIntent(text)) return "delete_file";
  if (looksLikeModifyIntent(text)) return "update_file";
  if (looksLikeCreateIntent(text)) return "create_file";
  return fallback;
}

// Pending approval + ordinary message must not enter the model tool loop (fabricated
// execution narration + silent pending clear). Deterministic waiting reply, pending kept.
export const AWAITING_APPROVAL_REPLY = "上一步还在等你批准，批准前我不会执行，也没有对仓库做任何改动。点上面卡片的「批准执行」我就继续；不想做了就点「拒绝」。";
export const isApprovalPending = (p) => Boolean(p && p.status === "pending" && (p.actionType === "command_confirmation" || p.actionType === "mcp_write_approval"));
export function buildPendingAction({ actionType = "modify_file", knownParams = {}, missingSlots = [], candidateOptions = [], question = "" } = {}) {
  return {
    actionId: "pa-" + crypto.randomUUID().slice(0, 12),
    status: "pending",
    actionType,
    knownParams: {
      repo: knownParams.repo || null,
      prNumber: knownParams.prNumber || null,
      prUrl: knownParams.prUrl || null,
      branch: knownParams.branch || null,
      targetPaths: Array.isArray(knownParams.targetPaths) ? [...new Set(knownParams.targetPaths)] : [],
      ...(typeof knownParams.command === "string" ? { command: knownParams.command.slice(0, 512) } : {}), ...(Array.isArray(knownParams.commands) ? { commands: knownParams.commands.slice(0, 20).map((c) => String(c).slice(0, 512)) } : {}),
      ...(typeof knownParams.patchBlobSha === "string" && knownParams.patchBlobSha ? { patchBlobSha: knownParams.patchBlobSha.slice(0, 40) } : {}), ...(Number.isFinite(knownParams.timeoutMs) ? { timeoutMs: Math.trunc(knownParams.timeoutMs) } : {}), ...(typeof knownParams.toolCallId === "string" && knownParams.toolCallId ? { toolCallId: knownParams.toolCallId.slice(0, 160) } : {}), ...(Array.isArray(knownParams.toolCallIds) && knownParams.toolCallIds.length ? { toolCallIds: [...new Set(knownParams.toolCallIds.map((id) => String(id).slice(0, 160)).filter(Boolean))].slice(0, 20) } : {}),
      ...(typeof knownParams.toolName === "string" ? { toolName: knownParams.toolName.slice(0, 80) } : {}), ...(knownParams.args && typeof knownParams.args === "object" ? { args: knownParams.args } : {}),
      ...(Array.isArray(knownParams.fileWrites) && knownParams.fileWrites.length ? { fileWrites: knownParams.fileWrites.slice(0, 20).map((w) => ({ path: String(w?.path || "").slice(0, 200), content: String(w?.content || "") })) } : {}), ...(knownParams.approvalBinding ? { approvalBinding: knownParams.approvalBinding } : {}), ...(knownParams.source === "explicit_write_batch" ? { source: "explicit_write_batch" } : {}),
    },
    missingSlots: Array.isArray(missingSlots) && missingSlots.length ? [...new Set(missingSlots)] : ["targetPath"],
    candidateOptions: (Array.isArray(candidateOptions) ? candidateOptions : []).slice(0, 20).map((o) => ({
      path: typeof o === "string" ? o : String(o?.path || ""),
      status: o?.status || "modified",
      prNumber: o?.prNumber || knownParams.prNumber || null,
      branch: o?.branch || knownParams.branch || null,
    })).filter((o) => o.path),
    question: String(question || "").slice(0, 400),
    createdAt: new Date().toISOString(),
  };
}

export function buildClarifyForResult({ message, question, repo, continuity, resolvedPrCtx }) {
  const candidates = normalizeCandidateFiles(continuity, resolvedPrCtx);
  const explicitPaths = extractExplicitPathsFromText(message, candidates);
  const prNumber = resolvedPrCtx?.pr?.number || continuity?.boundPr?.number || null;
  const prUrl = resolvedPrCtx?.pr?.url || continuity?.boundPr?.url || null;
  const branch = resolvedPrCtx?.branch || continuity?.boundBranch || null;
  const actionType = inferActionType(message, "clarify_general");
  const missingSlots = [];
  if (!explicitPaths.length && actionType !== "clarify_general") missingSlots.push("targetPath");
  else if (explicitPaths.length && /吗[？?]?$|确认/.test(question)) missingSlots.push("confirmation");
  else missingSlots.push(actionType === "clarify_general" ? "intent" : "scope");
  return buildPendingAction({
    actionType,
    knownParams: { repo, prNumber, prUrl, branch, targetPaths: explicitPaths },
    missingSlots,
    candidateOptions: candidates,
    question,
  });
}

function buildNumberedDeleteQuestion(candidates, prNumber) {
  const header = prNumber
    ? `PR #${prNumber} 涉及多个改动文件，请回复序号或文件名确认要删除的文件：`
    : "当前对话涉及多个改动文件，请回复序号或文件名确认要删除的文件：";
  return header + "\n" + candidates.map((c, idx) => `${idx + 1}. ${c.path}`).join("\n");
}

function buildActionInstruction(actionType, targetPaths, rawMessage) {
  if (actionType === "delete_file" && targetPaths.length) {
    return `删除目标文件：${targetPaths.join("、")}`;
  }
  if ((actionType === "update_file" || actionType === "modify_file") && targetPaths.length) {
    return `${rawMessage}（目标文件：${targetPaths.join("、")}）`;
  }
  return rawMessage;
}

export function resolveDirectDeleteBeforeClassifier({ message, repo, continuity, resolvedPrCtx, hasResolvedPrRef = false }) {
  if (!looksLikeDeleteIntent(message)) return null;
  const candidates = normalizeCandidateFiles(continuity, resolvedPrCtx);
  const explicitPaths = extractExplicitPathsFromText(message, candidates);
  const prNumber = resolvedPrCtx?.pr?.number || continuity?.boundPr?.number || null;
  const prUrl = resolvedPrCtx?.pr?.url || continuity?.boundPr?.url || null;
  const branch = resolvedPrCtx?.branch || continuity?.boundBranch || null;

  if (explicitPaths.length >= 1) {
    const resolvedAction = { actionType: "delete_file", targetPaths: explicitPaths, prNumber, branch };
    return {
      kind: "work",
      instruction: buildActionInstruction("delete_file", explicitPaths, message),
      resolvedAction,
      skipReplayHistory: true,
    };
  }
  if (candidates.length === 1) {
    const targetPaths = [candidates[0].path];
    const question = `确认删除 PR #${prNumber || candidates[0].prNumber || ""} 中的 ${targetPaths[0]} 吗？回复“确认删除”才会执行。`;
    const pendingAction = buildPendingAction({
      actionType: "delete_file",
      knownParams: { repo, prNumber, prUrl, branch, targetPaths },
      missingSlots: ["confirmation"],
      candidateOptions: candidates,
      question,
    });
    return { kind: "clarify", question, pendingAction };
  }
  if (candidates.length > 1) {
    const question = buildNumberedDeleteQuestion(candidates, prNumber);
    const pendingAction = buildPendingAction({
      actionType: "delete_file",
      knownParams: { repo, prNumber, prUrl, branch, targetPaths: [] },
      missingSlots: ["targetPath"],
      candidateOptions: candidates,
      question,
    });
    return { kind: "clarify", question, pendingAction };
  }
  if (hasResolvedPrRef && prNumber && candidates.length === 0) {
    const question = `未从 PR #${prNumber} 解析到可删除的文件清单，请直接回复要删除的文件路径（如 thesis.md）。`;
    const pendingAction = buildPendingAction({
      actionType: "delete_file",
      knownParams: { repo, prNumber, prUrl, branch, targetPaths: [] },
      missingSlots: ["targetPath"],
      candidateOptions: [],
      question,
    });
    return { kind: "clarify", question, pendingAction };
  }
  return null;
}

function parseCandidateSelection(message, candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const numbers = [...String(message || "").matchAll(/\d{1,2}/g)].map((m) => Number(m[0]));
  const indexes = numbers.length ? numbers : (/全部|全选|都要|所有|all/i.test(String(message || "")) ? candidates.map((_, i) => i + 1) : []);
  if (!indexes.length || indexes.some((n) => n < 1 || n > candidates.length)) return [];
  return [...new Set(indexes)];
}

export function resolvePendingActionTurn({ pendingAction, message, repo, continuity, resolvedPrCtx, hasPrRef = false }) {
  if (!pendingAction || pendingAction.status !== "pending") return null;
  const trimmed = String(message || "").trim();
  if (!trimmed) return null;

  if (looksLikeCancelIntent(trimmed)) {
    return {
      matched: true, decision: "cancel", clearPendingAction: true,
      reply: pendingAction.actionType === "command_confirmation" ? "已取消这条命令请求；命令尚未执行。" : "已取消待办操作，尚未对仓库文件做出改动。",
    };
  }

  if (pendingAction.actionType === "command_confirmation") {
    const commands = (Array.isArray(pendingAction.knownParams?.commands) && pendingAction.knownParams.commands.length ? pendingAction.knownParams.commands : [pendingAction.knownParams?.command || ""]).map((c) => String(c).trim()).filter(Boolean);
    const command = commands.join(" && ");
    if (!commands.length || isCommandExplainIntent(trimmed) || !isCommandExecuteIntent(trimmed)) return null;
    const needsSecondConfirmation = commands.some((c) => commandNeedsImpactConfirmation(c));
    if (needsSecondConfirmation && (!pendingAction.impactConfirmed || !isExplicitHighImpactConfirmation(trimmed))) {
      const confirmedPendingAction = { ...pendingAction, impactConfirmed: true };
      return {
        matched: true, decision: "clarify", clearPendingAction: false, pendingAction: confirmedPendingAction,
        question: "该命令涉及删除、覆盖、权限或生产影响。目标仓库「" + String(pendingAction.knownParams?.repo || "") +
          "」，分支「" + String(pendingAction.knownParams?.branch || "尚未绑定任务分支") +
          "」。请再次明确回复「确认影响并执行」；未收到二次确认前不会运行命令。",
      };
    }
    return {
      matched: true, decision: "execute", clearPendingAction: true, skipReplayHistory: true,
      instruction: "在任务工作区执行已确认命令：" + command,
      resolvedAction: { actionType: commands.length === 1 && isDeploymentCommand(commands[0]) ? "deployment_command" : "workspace_exec", command, commands, patchBlobSha: pendingAction.knownParams?.patchBlobSha || null, timeoutMs: pendingAction.knownParams?.timeoutMs || null, toolCallId: pendingAction.knownParams?.toolCallId || null, branch: pendingAction.knownParams?.branch || continuity?.boundBranch || resolvedPrCtx?.branch || null, impactConfirmed: true, ...(pendingAction.knownParams?.fileWrites?.length ? { fileWrites: pendingAction.knownParams.fileWrites } : {}), ...(pendingAction.knownParams?.source ? { source: pendingAction.knownParams.source } : {}) },
      auditType: "task.command.confirmed",
    };
  }
  const candidates = normalizeCandidateFiles(
    continuity,
    resolvedPrCtx?.files?.length ? resolvedPrCtx : { files: pendingAction.candidateOptions || [] },
  );
  const prNumber = resolvedPrCtx?.pr?.number || pendingAction.knownParams?.prNumber || continuity?.boundPr?.number || null;
  const prUrl = resolvedPrCtx?.pr?.url || pendingAction.knownParams?.prUrl || continuity?.boundPr?.url || null;
  const branch = resolvedPrCtx?.branch || pendingAction.knownParams?.branch || continuity?.boundBranch || null;

  // General non-file clarify (e.g. "要只说明还是改代码？") with no candidates: allow explicit full sentence re-routing while clearing pending.
  const isGeneralClarify = pendingAction.actionType === "clarify_general" && !pendingAction.candidateOptions?.length && !(pendingAction.knownParams?.targetPaths?.length);
  const explicitPaths = extractExplicitPathsFromText(trimmed, candidates);
  const selectedIndexes = parseCandidateSelection(trimmed, candidates);
  const idxChoice = selectedIndexes.length === 1 ? candidates[selectedIndexes[0] - 1] : null;
  const chooseAll = /^(?:全部|都要|所有|都删了?|all)[！!。.\s]*$/i.test(trimmed) && candidates.length > 0;
  const confirmed = looksLikeConfirmIntent(trimmed) || (looksLikeDeleteIntent(trimmed) && (pendingAction.actionType === "delete_file" || (pendingAction.actionType === "clarify_general" && candidates.length > 0)));

  if (isGeneralClarify && !hasPrRef && !selectedIndexes.length && !idxChoice && !(confirmed && candidates.length)) {
    return null;
  }

  // User pasted a PR link/number during clarification: auto-resolve PR files
  if (hasPrRef) {
    if (explicitPaths.length) {
      const actionType = pendingAction.actionType === "clarify_general" ? inferActionType(trimmed, "modify_file") : pendingAction.actionType;
      return {
        matched: true,
        decision: "execute",
        clearPendingAction: true,
        skipReplayHistory: true,
        instruction: buildActionInstruction(actionType, explicitPaths, trimmed),
        resolvedAction: { actionType, targetPaths: explicitPaths, prNumber, branch },
      };
    }
    if (candidates.length === 1) {
      const actionType = pendingAction.actionType === "clarify_general" ? inferActionType(trimmed, "clarify_general") : pendingAction.actionType;
      if (actionType === "clarify_general") return { matched: true, decision: "clarify", clearPendingAction: false, pendingAction, question: "请明确要查看、解释、修改还是删除这个文件；未确认前不会改动仓库。" };
      const targetPaths = [candidates[0].path];
      return {
        matched: true,
        decision: "execute",
        clearPendingAction: true,
        skipReplayHistory: true,
        instruction: buildActionInstruction(actionType, targetPaths, trimmed),
        resolvedAction: { actionType, targetPaths, prNumber: candidates[0].prNumber || prNumber, branch: candidates[0].branch || branch },
      };
    }
    if (candidates.length > 1) {
      const question = buildNumberedDeleteQuestion(candidates, prNumber);
      return {
        matched: true,
        decision: "clarify",
        clearPendingAction: false,
        question,
        pendingAction: buildPendingAction({
          actionType: pendingAction.actionType === "clarify_general" ? "delete_file" : pendingAction.actionType,
          knownParams: { repo, prNumber, prUrl, branch, targetPaths: [] },
          missingSlots: ["targetPath"],
          candidateOptions: candidates,
          question,
        }),
      };
    }
  }

  let resolvedPaths = [];
  if (explicitPaths.length) resolvedPaths = explicitPaths;
  else if (pendingAction.missingSlots?.includes("confirmation") && pendingAction.knownParams?.targetPaths?.length) {
    const sameSelection = selectedIndexes.length && selectedIndexes.length === pendingAction.selectionIndexes?.length && selectedIndexes.every((n, i) => n === pendingAction.selectionIndexes[i]);
    if (confirmed || sameSelection) resolvedPaths = pendingAction.knownParams.targetPaths;
    else if (selectedIndexes.length) {
      const selectedPaths = candidates.filter((_, i) => selectedIndexes.includes(i + 1)).map((c) => c.path); const nextPendingAction = { ...buildPendingAction({ actionType: pendingAction.actionType, knownParams: { repo, prNumber, prUrl, branch, targetPaths: selectedPaths }, missingSlots: ["confirmation"], candidateOptions: candidates, question: "已将选择更新为「" + selectedPaths.join("、") + "」。请再次回复「" + selectedIndexes.join("+") + "」确认删除。" }), selectionIndexes: selectedIndexes };
      return { matched: true, decision: "clarify", clearPendingAction: false, pendingAction: nextPendingAction, question: nextPendingAction.question };
    }
  } else if (pendingAction.missingSlots?.includes("targetPath") && selectedIndexes.length > 1) {
    const selectedPaths = candidates.filter((_, i) => selectedIndexes.includes(i + 1)).map((c) => c.path);
    const nextPendingAction = {
      ...buildPendingAction({
        actionType: pendingAction.actionType,
        knownParams: { repo, prNumber, prUrl, branch, targetPaths: selectedPaths },
        missingSlots: ["confirmation"],
        candidateOptions: candidates,
        question: "已选择「" + selectedPaths.join("、") + "」。请再次回复「" + selectedIndexes.join("+") + "」确认删除；未确认前不会删除文件。",
      }),
      selectionIndexes: selectedIndexes,
    };
    return { matched: true, decision: "clarify", clearPendingAction: false, pendingAction: nextPendingAction, question: nextPendingAction.question };
  } else if (idxChoice) resolvedPaths = [idxChoice.path];
  else if (chooseAll) resolvedPaths = candidates.map((c) => c.path);
  else if (confirmed) {
    if (pendingAction.knownParams?.targetPaths?.length) resolvedPaths = pendingAction.knownParams.targetPaths;
    else if (candidates.length === 1) resolvedPaths = [candidates[0].path];
    else if (candidates.length > 1) {
      const question = buildNumberedDeleteQuestion(candidates, prNumber);
      return {
        matched: true,
        decision: "clarify",
        clearPendingAction: false,
        question,
        pendingAction: buildPendingAction({
          actionType: pendingAction.actionType,
          knownParams: { repo, prNumber, prUrl, branch, targetPaths: [] },
          missingSlots: ["targetPath"],
          candidateOptions: candidates,
          question,
        }),
      };
    }
  } else if (
    !isGeneralClarify
    && pendingAction.missingSlots?.includes("targetPath")
    && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(trimmed)
    && !/^\d+$/.test(trimmed)
  ) {
    resolvedPaths = [trimmed];
  }

  if (resolvedPaths.length) {
    const actionType = pendingAction.actionType === "clarify_general"
      ? (looksLikeDeleteIntent(trimmed) ? "delete_file" : "modify_file")
      : pendingAction.actionType;
    return {
      matched: true,
      decision: "execute",
      clearPendingAction: true,
      skipReplayHistory: true,
      instruction: buildActionInstruction(actionType, resolvedPaths, trimmed),
      resolvedAction: { actionType, targetPaths: resolvedPaths, prNumber, branch },
    };
  }

  // Non-empty slot answer when pendingAction already has concrete targetPaths and was waiting for scope/details
  if (pendingAction.knownParams?.targetPaths?.length && pendingAction.actionType !== "clarify_general") {
    const targetPaths = pendingAction.knownParams.targetPaths;
    return {
      matched: true,
      decision: "execute",
      clearPendingAction: true,
      skipReplayHistory: true,
      instruction: buildActionInstruction(pendingAction.actionType, targetPaths, trimmed),
      resolvedAction: { actionType: pendingAction.actionType, targetPaths, prNumber, branch },
    };
  }

  return null;
}

export function evaluateDeterministicTurn({ activePendingAction, message, repo, continuity, resolvedPrCtx, hasPrRef }) {
  if (activePendingAction?.status === "pending") {
    const slotRes = resolvePendingActionTurn({ pendingAction: activePendingAction, message, repo, continuity, resolvedPrCtx, hasPrRef });
    if (slotRes?.matched) return slotRes;
  }
  const direct = resolveDirectDeleteBeforeClassifier({ message, repo, continuity, resolvedPrCtx, hasResolvedPrRef: hasPrRef });
  if (direct?.kind === "work") {
    return {
      matched: true,
      decision: "execute",
      clearPendingAction: Boolean(activePendingAction?.status === "pending"),
      skipReplayHistory: true,
      instruction: direct.instruction,
      resolvedAction: direct.resolvedAction,
      auditType: null,
    };
  }
  if (direct?.kind === "clarify") {
    return {
      matched: true,
      decision: "clarify",
      clearPendingAction: false,
      question: direct.question,
      pendingAction: direct.pendingAction,
    };
  }
  return null;
}


