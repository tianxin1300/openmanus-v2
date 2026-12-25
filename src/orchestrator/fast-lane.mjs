import {
  getBranch,
  getPullRequestInfo,
  listPullRequestFiles,
  checkRunsOnce,
  readRepositoryFileRange,
  locateFileAcrossCandidates,
  describeMissingFile,
  isFileNotFoundError,
} from "../tools/github.mjs";
import { extractExplicitPathsFromText, looksLikeDeleteIntent } from "./pending-action.mjs";

const WRITE_ACTION_RE = /修改|改写|替换|追加|新增|添加|创建|新建|写入|删掉|删除|移除|合并|发布|部署|修复|重构|\b(edit|modify|patch|replace|append|create|add|write|delete|remove|rm|merge|deploy|fix)\b/i;
const FILE_READ_VERB_RE = /读|查看|看下|看一下|打开|展示|显示|输出|打印|检查|浏览|\b(read|cat|head|tail|view|show|open|inspect|print)\b/i;
const LINE_RANGE_RE = /(?:第\s*(\d{1,5})\s*[-到至~]\s*(\d{1,5})\s*行|lines?\s*(\d{1,5})\s*[-:]\s*(\d{1,5})|\bL(\d{1,5})-L?(\d{1,5})\b|前\s*(\d{1,4})\s*行|第\s*(\d{1,5})\s*行)/i;

export function startStepTiming(steps, stepId, nowMs = Date.now()) {
  const iso = new Date(nowMs).toISOString();
  return (Array.isArray(steps) ? steps : []).map((s) =>
    s.id === stepId ? { ...s, status: "in_progress", startedAt: s.startedAt || iso } : s
  );
}

export function completeStepTiming(step, patch = {}, nowMs = Date.now()) {
  const startedMs = Date.parse(step?.startedAt || "");
  const hasStart = Number.isFinite(startedMs);
  const durationMs = hasStart ? Math.max(1, nowMs - startedMs) : null;
  return {
    ...step,
    ...patch,
    status: patch.status || "completed",
    ...(hasStart ? { startedAt: step.startedAt, endedAt: new Date(nowMs).toISOString(), durationMs } : { endedAt: new Date(nowMs).toISOString() }),
  };
}

export function computeTaskTimings(task, extra = {}, nowMs = Date.now()) {
  const steps = Array.isArray(task?.steps) ? task.steps : [];
  const findDur = (id) => {
    const s = steps.find((x) => x.id === id);
    return Number.isFinite(s?.durationMs) && s.durationMs > 0 ? s.durationMs : null;
  };
  const modelSteps = steps.filter((s) => (s.source === "model" || s.source === "longdoc") && Number.isFinite(s.durationMs) && s.durationMs > 0);
  const modelMs = modelSteps.reduce((sum, step) => sum + step.durationMs, 0);
  const createdMs = Date.parse(task?.createdAt || "");
  const prev = task?.timings && typeof task.timings === "object" ? task.timings : {};
  const terminal = ["AWAITING_APPROVAL", "DELIVERED", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT", "PARTIALLY_DELIVERED", "EXPIRED"].includes(task?.status);
  const updatedMs = Date.parse(task?.updatedAt || "");
  const endMs = terminal && Number.isFinite(updatedMs) ? updatedMs : nowMs;
  const cleanPrev = Object.fromEntries(Object.entries(prev).filter(([key, value]) => !/Ms$/.test(key) || (Number.isFinite(value) && value > 0)));
  const cleanExtra = Object.fromEntries(Object.entries(extra).filter(([key, value]) => !/Ms$/.test(key) || (Number.isFinite(value) && value > 0)));
  const totalMs = Number.isFinite(createdMs) ? Math.max(1, endMs - createdMs) : (Number.isFinite(prev.totalMs) && prev.totalMs > 0 ? prev.totalMs : null);
  return {
    ...cleanPrev,
    ...(findDur("server-branch") !== null ? { branchMs: findDur("server-branch") } : {}),
    ...(modelMs > 0 ? { executeMs: modelMs } : {}),
    ...(findDur("server-verification") !== null ? { ciMs: findDur("server-verification") } : {}),
    ...(findDur("server-pr") !== null ? { prMs: findDur("server-pr") } : {}),
    ...(totalMs !== null ? { totalMs } : {}),
    ...cleanExtra,
  };
}

function parseLineRange(text) {
  const m = String(text || "").match(LINE_RANGE_RE);
  if (!m) return { hasExplicitRange: false, startLine: 1, endLine: 120 };
  if (m[1] && m[2]) {
    const a = Math.max(1, Number(m[1]));
    const b = Math.max(a, Number(m[2]));
    return { hasExplicitRange: true, startLine: a, endLine: Math.min(a + 199, b) };
  }
  if (m[3] && m[4]) {
    const a = Math.max(1, Number(m[3]));
    const b = Math.max(a, Number(m[4]));
    return { hasExplicitRange: true, startLine: a, endLine: Math.min(a + 199, b) };
  }
  if (m[5] && m[6]) {
    const a = Math.max(1, Number(m[5]));
    const b = Math.max(a, Number(m[6]));
    return { hasExplicitRange: true, startLine: a, endLine: Math.min(a + 199, b) };
  }
  if (m[7]) return { hasExplicitRange: true, startLine: 1, endLine: Math.min(200, Math.max(1, Number(m[7]))) };
  const single = Math.max(1, Number(m[8] || 1));
  return { hasExplicitRange: true, startLine: Math.max(1, single - 10), endLine: single + 20 };
}

function isPrOrBranchQuery(message, continuity, resolvedPrCtx) {
  const s = String(message || "").trim();
  if (!s || WRITE_ACTION_RE.test(s) || looksLikeDeleteIntent(s)) return false;
  if (extractExplicitPathsFromText(s, continuity?.inheritDiff || []).length > 0 && LINE_RANGE_RE.test(s)) return false;
  const mentionsPr = /\bPR\s*#?\d+\b|github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|(?:^|[\s，。])(?:查|看|检查).{0,8}(?:PR|Pull\s*Request)|(?:PR|Pull\s*Request).{0,10}(?:状态|文件|改动|CI|检查|合并)/i.test(s);
  const mentionsBranch = /(?:查|看|检查|查看).{0,8}(?:当前)?分支|(?:分支|branch).{0,10}(?:状态|SHA|commit|最新)/i.test(s);
  const hasKnownTarget = Boolean(resolvedPrCtx?.pr?.number || continuity?.boundPr?.number || continuity?.boundBranch || /\b(?:code|work|feat|fix|perf)\/[A-Za-z0-9._/-]+|\bmain\b/.test(s));
  return (mentionsPr || mentionsBranch) && hasKnownTarget;
}

function parseExplicitBranchName(text) {
  const m = String(text || "").match(/\b((?:code|work|feat|fix|perf|docs|chore)\/[A-Za-z0-9._/-]+|main)\b/);
  return m ? m[1] : null;
}

async function runPrBranchFastLookup({ env, repo, message, continuity, resolvedPrCtx, scope }) {
  const prNum = resolvedPrCtx?.pr?.number || continuity?.boundPr?.number || null;
  const branchHint = parseExplicitBranchName(message)
    || (resolvedPrCtx?.merged ? "main" : (resolvedPrCtx?.branch || continuity?.boundBranch || null));
  const [prInfo, prFiles, branchInfo] = await Promise.all([
    prNum ? getPullRequestInfo(env, repo, prNum, scope).catch(() => null) : Promise.resolve(null),
    prNum ? listPullRequestFiles(env, repo, prNum, scope).catch(() => []) : Promise.resolve([]),
    branchHint ? getBranch(env, repo, branchHint, scope).catch(() => null) : Promise.resolve(null),
  ]);
  const headSha = branchInfo?.commit?.sha || prInfo?.head?.sha || null;
  const checkProbe = headSha ? await checkRunsOnce(env, repo, headSha, scope).catch(() => null) : null;

  const lines = [];
  if (prNum) {
    const state = prInfo?.merged || prInfo?.merged_at ? "已合并" : (prInfo?.state === "closed" ? "已关闭" : "开启中");
    const headRef = prInfo?.head?.ref || branchHint || "-";
    const baseRef = prInfo?.base?.ref || "main";
    lines.push(`**PR #${prNum}**（${state}）${prInfo?.title ? `：${prInfo.title}` : ""}`);
    lines.push(`- 分支：\`${headRef}\` → \`${baseRef}\``);
    if (prInfo?.html_url) lines.push(`- 链接：${prInfo.html_url}`);
    if (prInfo?.merge_commit_sha) lines.push(`- Merge SHA：\`${prInfo.merge_commit_sha}\``);
    if (prFiles.length) {
      const preview = prFiles.slice(0, 25).map((f) => `\`${f}\``).join("、");
      lines.push(`- 改动文件（${prFiles.length}）：${preview}${prFiles.length > 25 ? " 等" : ""}`);
    }
  }
  if (branchHint && branchInfo?.commit?.sha) {
    lines.push(`- 分支 \`${branchHint}\` 最新 SHA：\`${branchInfo.commit.sha}\``);
  } else if (!prNum && branchHint) {
    lines.push(`未找到分支 \`${branchHint}\` 或暂无读取结果。`);
  }
  if (checkProbe) {
    const ciText = checkProbe.done
      ? `${checkProbe.conclusion === "success" ? "已通过" : "失败（" + checkProbe.conclusion + "）"}`
      : `运行中（${checkProbe.status}）`;
    lines.push(`- CI 检查：${ciText}${checkProbe.runUrl ? `（[Run](${checkProbe.runUrl})）` : ""}`);
  }
  if (!lines.length) return null;
  return lines.join("\n");
}

function parseFileRangeReadQuery(message, continuity, resolvedPrCtx) {
  const s = String(message || "").trim();
  if (!s || WRITE_ACTION_RE.test(s) || looksLikeDeleteIntent(s)) return null;
  if (/[？?]\s*$/.test(s) && /怎么|为什么|如何|哪个|是否|吗[？?]?$/.test(s) && !LINE_RANGE_RE.test(s)) return null;
  const candidates = resolvedPrCtx?.files?.length ? resolvedPrCtx.files : (continuity?.inheritDiff || []);
  const explicitPaths = extractExplicitPathsFromText(s, candidates);
  const range = parseLineRange(s);
  let targetPath = explicitPaths[0] || "";
  if (!targetPath && candidates.length === 1 && (range.hasExplicitRange || FILE_READ_VERB_RE.test(s))) {
    targetPath = candidates[0].path;
  }
  if (!targetPath) return null;
  if (!range.hasExplicitRange && !FILE_READ_VERB_RE.test(s)) return null;
  const branch = parseExplicitBranchName(s)
    || (resolvedPrCtx?.merged ? "main" : (resolvedPrCtx?.branch || continuity?.boundBranch || "main"));
  return { path: targetPath, branch, startLine: range.startLine, endLine: range.endLine };
}

export async function tryFastLaneChat({ env, user, repo, message, continuity, resolvedPrCtx, routeStartMs, contextMs }) {
  if (!repo || !env?.MY_GITHUB_MCP || !env?.MCP_DISPATCH_TOKEN) return null;
  const scope = { user };

  if (isPrOrBranchQuery(message, continuity, resolvedPrCtx)) {
    const execStart = Date.now();
    const reply = await runPrBranchFastLookup({ env, repo, message, continuity, resolvedPrCtx, scope });
    if (reply) {
      return {
        matched: true,
        fastLane: "pr_branch_lookup",
        reply,
        timings: {
          fastLane: "pr_branch_lookup",
          contextMs: contextMs ?? 0,
          executeMs: Date.now() - execStart,
          totalMs: Date.now() - routeStartMs,
        },
      };
    }
  }

  const readReq = parseFileRangeReadQuery(message, continuity, resolvedPrCtx);
  if (!readReq) return null;
  const execStart = Date.now();
  let usedBranch = readReq.branch || "main";
  let data = null;
  try {
    data = await readRepositoryFileRange(env, repo, usedBranch, readReq.path, {
      startLine: readReq.startLine,
      endLine: readReq.endLine,
    }, scope);
  } catch (err) {
    if (!isFileNotFoundError(err)) throw err;
    const located = await locateFileAcrossCandidates(env, repo, readReq.path, scope, {
      currentBranch: usedBranch,
      parentBranch: continuity?.inheritBranch || continuity?.boundBranch || null,
      parentPr: continuity?.boundPr || null,
      preferredPrNumber: resolvedPrCtx?.pr?.number || continuity?.boundPr?.number || null,
    });
    if (located.found) {
      usedBranch = located.branch;
      data = await readRepositoryFileRange(env, repo, usedBranch, readReq.path, {
        startLine: readReq.startLine,
        endLine: readReq.endLine,
      }, scope);
    } else {
      const missing = await describeMissingFile(env, repo, usedBranch, readReq.path, scope);
      return {
        matched: true,
        fastLane: "file_range_read",
        reply: missing.message,
        timings: {
          fastLane: "file_range_read",
          contextMs: contextMs ?? 0,
          executeMs: Date.now() - execStart,
          totalMs: Date.now() - routeStartMs,
        },
      };
    }
  }

  const ext = (readReq.path.split(".").pop() || "txt").toLowerCase();
  const truncNote = data.truncated && data.nextStartLine
    ? `\n\n已截断（第 ${data.startLine}-${data.endLine} 行，共 ${data.totalLines} 行）。可继续查看第 ${data.nextStartLine}-${Math.min(data.totalLines, data.nextStartLine + 119)} 行。`
    : "";
  const reply = `**\`${readReq.path}\`**（分支 \`${usedBranch}\`，第 ${data.startLine}-${data.endLine} / 共 ${data.totalLines} 行）\n\n\`\`\`${ext}\n${data.content}\n\`\`\`${truncNote}`;
  return {
    matched: true,
    fastLane: "file_range_read",
    path: readReq.path,
    branch: usedBranch,
    reply,
    timings: {
      fastLane: "file_range_read",
      contextMs: contextMs ?? 0,
      executeMs: Date.now() - execStart,
      totalMs: Date.now() - routeStartMs,
    },
  };
}

export function tryFastLaneWork({ message, continuity, resolvedPrCtx }) {
  const s = String(message || "").trim();
  if (!s) return null;
  const candidates = resolvedPrCtx?.files?.length ? resolvedPrCtx.files : (continuity?.inheritDiff || []);
  const explicitPaths = extractExplicitPathsFromText(s, candidates);
  const prNumber = resolvedPrCtx?.pr?.number || continuity?.boundPr?.number || null;
  const branch = resolvedPrCtx?.branch || continuity?.boundBranch || null;

  const replaceMatch = s.match(/把[\s\S]{0,80}?[里的中]\s*[`「"']([^`」"']+)[`」"']\s*(?:修改为|替换为|改成|改为)\s*[`「"']([^`」"']*)[`」"']/);
  if (replaceMatch && (explicitPaths.length === 1 || candidates.length === 1)) {
    const targetPath = explicitPaths[0] || candidates[0].path;
    return {
      kind: "work",
      instruction: `修改文件 ${targetPath}（确定性替换）`,
      resolvedAction: {
        actionType: "patch_file",
        targetPaths: [targetPath],
        search: replaceMatch[1],
        replace: replaceMatch[2],
        prNumber,
        branch,
      },
      skipReplayHistory: true,
      fastLane: "deterministic_patch",
    };
  }

  const appendMatch = s.match(/末尾(?:追加|添加|加上)\s*(?:一行)?\s*[`「"']([^`」"']+)[`」"']/);
  if (appendMatch && (explicitPaths.length === 1 || candidates.length === 1)) {
    const targetPath = explicitPaths[0] || candidates[0].path;
    return {
      kind: "work",
      instruction: `在 ${targetPath} 末尾追加指定内容`,
      resolvedAction: {
        actionType: "patch_file",
        targetPaths: [targetPath],
        appendLine: appendMatch[1],
        prNumber,
        branch,
      },
      skipReplayHistory: true,
      fastLane: "deterministic_patch",
    };
  }

  return null;
}
