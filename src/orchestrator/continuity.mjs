import { getTaskRecord } from "../workflow/task-store.mjs";

const MAX_CHAIN_HOPS = 20;
const MAX_HISTORY_MESSAGES = 24;
const MAX_HISTORY_CHARS = 32000;

export function isChatOrClarify(task) {
  if (!task || typeof task !== "object") return false;
  return task.threadType === "chat" || task.status === "CHAT";
}

export function isWorkTaskWithState(task) {
  if (!task || typeof task !== "object") return false;
  if (isChatOrClarify(task)) return false;
  const hasBranch = typeof task.branch === "string" && Boolean(task.branch.trim());
  const hasPr = Boolean(task.pr?.number);
  const hasMerge = Boolean(task.mergeSha || task.pr?.merged);
  const hasDiff = Array.isArray(task.diff) && task.diff.length > 0;
  return hasBranch || hasPr || hasMerge || hasDiff;
}

export function extractPrNumberHint(text, associatedPrNumbers = []) {
  const s = String(text || "");
  if (!s) return null;
  const known = new Set((associatedPrNumbers || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0));
  const prUrlMatch = s.match(/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d{1,6})\b/i) || s.match(/(?:^|[\s(])\/?pull\/(\d{1,6})\b/i);
  if (prUrlMatch) return Number(prUrlMatch[1]);
  const explicit = s.match(/(?:pr\s*#?|#)\s*(\d{1,6})\b/i);
  if (explicit) return Number(explicit[1]);
  const contextual = s.match(/(?:在|去|进|看|改|删|合并)\s*(\d{1,6})(?!\s*(?:行|列|字|个|秒|分钟|页|步|轮|次|条|MB|KB))/);
  if (contextual) {
    const n = Number(contextual[1]);
    if (known.size === 0 || known.has(n)) return n;
  }
  const nums = [...s.matchAll(/\b(\d{1,6})\b/g)].map((m) => Number(m[1]));
  for (const n of nums) {
    if (known.has(n)) return n;
  }
  return null;
}

function mergeHistory(chainNewestFirst) {
  const combined = [];
  const seen = new Set();
  let order = 0;
  for (let i = chainNewestFirst.length - 1; i >= 0; i--) {
    for (const m of Array.isArray(chainNewestFirst[i]?.messages) ? chainNewestFirst[i].messages : []) {
      if (!m || typeof m.content !== "string" || !m.content.trim()) continue;
      const key = `${m.role}:${m.content.slice(0, 120)}:${m.at || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({ role: m.role === "assistant" ? "assistant" : "user", content: m.content.slice(0, 4000), at: m.at || "", order: order++ });
    }
  }
  combined.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) || a.order - b.order);
  const picked = [];
  let chars = 0;
  for (let i = combined.length - 1; i >= 0 && picked.length < MAX_HISTORY_MESSAGES; i--) {
    const m = combined[i];
    if (chars + m.content.length > MAX_HISTORY_CHARS) break;
    chars += m.content.length;
    picked.unshift({ role: m.role, content: m.content });
  }
  return picked;
}

function collectFiles(chainNewestFirst) {
  const byPath = new Map();
  for (let i = chainNewestFirst.length - 1; i >= 0; i--) {
    const t = chainNewestFirst[i];
    const list = [
      ...(Array.isArray(t?.inheritDiff) ? t.inheritDiff : []),
      ...(Array.isArray(t?.diff) ? t.diff : []),
    ];
    for (const d of list) {
      if (!d || typeof d.path !== "string" || !d.path.trim()) continue;
      byPath.set(d.path, { path: d.path, status: d.status || "modified", branch: t?.branch || t?.inheritBranch || null, prNumber: t?.pr?.number || t?.inheritPr?.number || null });
    }
  }
  return [...byPath.values()];
}

export function classifyAncestorBranchState(ancestor) {
  if (!ancestor) return { branchState: "none", resolvedRef: "main", inheritBranch: null, mergedFromPr: null, mergedFromSha: null };
  const merged = Boolean(ancestor.mergeSha || ancestor.pr?.merged || ancestor.branchState === "merged_main");
  if (merged) {
    return {
      branchState: "merged_main",
      resolvedRef: "main",
      inheritBranch: null,
      mergedFromPr: ancestor.pr || ancestor.inheritPr || ancestor.mergedFromPr || null,
      mergedFromSha: ancestor.mergeSha || ancestor.mergedFromSha || null,
    };
  }
  const branch = (typeof ancestor.branch === "string" && ancestor.branch.trim() && ancestor.branch !== "main")
    ? ancestor.branch.trim()
    : ((typeof ancestor.inheritBranch === "string" && ancestor.inheritBranch.trim() && ancestor.inheritBranch !== "main") ? ancestor.inheritBranch.trim() : null);
  if (branch) {
    return { branchState: "unmerged_branch", resolvedRef: branch, inheritBranch: branch, mergedFromPr: null, mergedFromSha: null };
  }
  return { branchState: "none", resolvedRef: "main", inheritBranch: null, mergedFromPr: null, mergedFromSha: null };
}

export async function resolveAncestorContext(env, userId, repo, startTask, { maxHops = MAX_CHAIN_HOPS } = {}) {
  const chain = [];
  const visited = new Set();
  let cur = startTask || null;
  if (cur?.latestTaskId && env?.TASKS && userId && repo) {
    const latest = await getTaskRecord(env, userId, repo, cur.latestTaskId).catch(() => null);
    if (latest && latest.userId === userId && latest.repo === repo) cur = latest;
  }
  let hops = 0;

  while (cur && hops < maxHops) {
    const id = cur.taskId || "";
    if (id && visited.has(id)) break;
    if (id) visited.add(id);
    chain.push(cur);
    hops++;
    const nextId = cur.parentTaskId || cur.lastWorkTaskId || cur.upgradedFromThreadId || null;
    if (!nextId || !env?.TASKS || !userId || !repo || visited.has(nextId)) break;
    try {
      cur = await getTaskRecord(env, userId, repo, nextId);
    } catch {
      cur = null;
    }
  }

  // Find nearest work ancestor carrying branch/PR/merge/diff state (never stop at chat/clarify).
  let ancestorTask = chain.find((t) => isWorkTaskWithState(t)) || null;
  if (!ancestorTask) {
    ancestorTask = chain.find((t) => Boolean(t?.inheritBranch || t?.inheritPr?.number || (Array.isArray(t?.inheritDiff) && t.inheritDiff.length))) || null;
  }

  const branchInfo = classifyAncestorBranchState(ancestorTask);
  const associatedPrs = [];
  const seenPr = new Set();
  for (const t of chain) {
    for (const p of [t?.pr, t?.inheritPr, t?.boundPr, t?.mergedFromPr]) {
      if (p?.number && !seenPr.has(p.number)) {
        seenPr.add(p.number);
        associatedPrs.push({ number: p.number, url: p.url || null, merged: Boolean(p.merged || t?.mergeSha) });
      }
    }
  }
  const files = collectFiles(chain);
  const historyMessages = mergeHistory(chain);
  const oldest = chain[chain.length - 1] || null;
  const rootThreadId = chain.find((t) => typeof t?.rootThreadId === "string" && t.rootThreadId)?.rootThreadId
    || oldest?.taskId
    || startTask?.taskId
    || null;
  const correlationId = chain.find((t) => typeof t?.correlationId === "string" && t.correlationId)?.correlationId || null;
  const boundPr = associatedPrs[0] || ancestorTask?.pr || ancestorTask?.inheritPr || null;
  const boundBranch = branchInfo.inheritBranch || (branchInfo.branchState === "merged_main" ? "main" : (ancestorTask?.branch || null));

  const activePendingAction = chain.find((t) => t?.pendingAction?.status === "pending")?.pendingAction || null;

  return {
    chain,
    rootThreadId,
    correlationId,
    ancestorTask,
    ancestorTaskId: ancestorTask?.taskId || null,
    ancestorStatus: ancestorTask?.status || null,
    branchState: branchInfo.branchState,
    resolvedRef: branchInfo.resolvedRef,
    inheritBranch: branchInfo.inheritBranch,
    inheritHeadSha: ancestorTask?.headSha || ancestorTask?.inheritHeadSha || null,
    inheritDiff: files,
    inheritPr: boundPr,
    mergedFromPr: branchInfo.mergedFromPr,
    mergedFromSha: branchInfo.mergedFromSha,
    boundBranch,
    boundPr,
    associatedPrs,
    associatedPrNumbers: associatedPrs.map((p) => p.number),
    historyMessages,
    pendingAction: activePendingAction,
  };
}

export function buildContinuityPromptBlock(ctx, userMessage = "", resolvedPrCtx = null) {
  if (!ctx && !resolvedPrCtx) return "";
  const prHint = extractPrNumberHint(userMessage, ctx?.associatedPrNumbers || []);
  const lines = [];
  const prFiles = Array.isArray(resolvedPrCtx?.files) ? resolvedPrCtx.files : [];
  if (ctx?.boundBranch || ctx?.boundPr || ctx?.inheritDiff?.length || ctx?.ancestorStatus || resolvedPrCtx?.pr?.number || prFiles.length) {
    lines.push("Conversation Continuity Context:");
    if (ctx?.rootThreadId) lines.push("- threadId: " + ctx.rootThreadId);
    if (ctx?.ancestorTaskId) lines.push("- lastWorkTaskId: " + ctx.ancestorTaskId + (ctx.ancestorStatus ? " (status: " + ctx.ancestorStatus + ")" : ""));
    if (ctx?.boundBranch) lines.push("- activeBranch: " + ctx.boundBranch + " (state: " + ctx.branchState + ")");
    if (ctx?.boundPr?.number) {
      lines.push("- associatedPR: #" + ctx.boundPr.number + (ctx.boundPr.merged ? " (MERGED)" : " (OPEN)") + (ctx.boundPr.url ? " " + ctx.boundPr.url : ""));
    }
    if (resolvedPrCtx?.pr?.number && resolvedPrCtx.pr.number !== ctx?.boundPr?.number) {
      lines.push("- referencedPR: #" + resolvedPrCtx.pr.number + (resolvedPrCtx.pr.merged ? " (MERGED)" : " (OPEN)") + (resolvedPrCtx.pr.url ? " " + resolvedPrCtx.pr.url : ""));
    }
    if (ctx?.mergedFromSha) lines.push("- mergedCommitSha: " + ctx.mergedFromSha + " (base follow-ups on latest main containing the merged file)");
    if (ctx?.inheritDiff?.length) {
      lines.push("- filesChangedInThread: " + ctx.inheritDiff.map((f) => `${f.path} (${f.status})`).join(", "));
    }
    if (prFiles.length) {
      lines.push("- resolvedPrFiles: " + prFiles.map((f) => f.path).join(", "));
    }
    if (prHint) {
      lines.push("- DISAMBIGUATION HIT: user message references #" + prHint + " -> interpret this as PR #" + prHint + ", NOT a line number!");
    }
  }
  lines.push(
    "Reference & Branch Disambiguation Rules:",
    "1. When the user mentions a number (e.g. '在65', '65', 'PR 65') and this conversation has an associated PR, ALWAYS interpret it as the PR number, NOT a line number.",
    "2. Short references like '这个', '就这个', '那个文件', '删掉', '改一下' default to the file(s) changed in the previous round of this conversation.",
    "3. Never tell the user to manually switch branches; the server automatically searches current branch -> parent task branch -> open PR -> main.",
  );
  return lines.join("\n");
}

export function normalizeAttachments(raw) {
  if (raw === undefined || raw === null) return { ok: true, items: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "invalid_attachments" };
  if (raw.length > 8) return { ok: false, error: "attachments_count_exceeded" };
  const items = [];
  let totalChars = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return { ok: false, error: "invalid_attachment_item" };
    const kind = ["file", "folder", "mention"].includes(entry.kind) ? entry.kind : "file";
    const name = typeof entry.name === "string" ? entry.name.trim().slice(0, 160) : "";
    const path = typeof entry.path === "string" ? entry.path.trim().slice(0, 240) : "";
    if (!name && !path) return { ok: false, error: "attachment_name_required" };
    const content = typeof entry.content === "string" ? entry.content : "";
    if (content.length > 64000) return { ok: false, error: "attachment_size_exceeded" };
    totalChars += content.length;
    if (totalChars > 120000) return { ok: false, error: "attachments_total_size_exceeded" };
    items.push({ kind, name: name || path, ...(path ? { path } : {}), ...(content ? { content } : {}) });
  }
  return { ok: true, items };
}

export function formatAttachmentSummary(attachments) {
  if (!attachments.length) return "";
  return "\n\nAttached context:\n" + attachments.map((a) => {
    const label = "[" + a.kind + "] " + (a.path || a.name);
    return a.content ? label + ":\n" + a.content.slice(0, 4000) : label;
  }).join("\n---\n");
}

