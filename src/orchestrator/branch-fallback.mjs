import { createBranch, findBranch, getBranch } from "../tools/github.mjs";
import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";

// Ensure is part of the approved write, never a silent extra step:
// every ensure (created or reused) writes a branch.ensure.verified
// audit event with the read-back head SHA, plus a structured log line.
async function auditEnsured(env, task, repo, result) {
  const payload = { repo, branch: result.branch, created: result.created, headSha: result.headSha, verified: true };
  console.log(JSON.stringify({ event: "branch_ensure_verified", ...payload }));
  if (!env?.AUDIT || !task?.userId || !task?.taskId) return false;
  try {
    await auditFor(env, { ...task, repo }).write(buildEventEnvelope({ ...task, repo }, "branch.ensure.verified", payload));
    return true;
  } catch { return false; }
}

export const DEFAULT_BRANCH = "main";

// Write batches never run on main and never ask the user to start a work
// task first: an unbound conversation gets the same code/task-<id> branch
// naming the work-task runner uses (runner.mjs), resolved once when the
// approval card is built so card, pendingAction and execution all agree.
export function taskBranchName(taskId) {
  // Runner work-task ids are hyphenless hex, so its branch suffix is 12
  // alphanumerics; chat ids are chat-<uuid>, so strip hyphens (and any
  // other punctuation) before truncating or the suffix would spend one
  // of the 12 chars on the uuid's first hyphen.
  const id = String(taskId || "").replace(/^chat-/, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  return "code/task-" + (id || "chat");
}

// A branch name the model (or stale state) invented with placeholder
// characters (code/task-?, code/task-*, <branch>, ...) must never reach
// an approval card or execution (2026-12-28 08:44 retest: the system
// prompt's code/task-* example came back as literal code/task-? and was
// carded, approved, then failed non_main_branch_required at the MCP).
export function isValidBranchName(branch) {
  const b = typeof branch === "string" ? branch.trim() : "";
  if (!b || b.length > 200) return false;
  if (/[?*~^:\\[\]<>\s\x00-\x1f\x7f]/.test(b)) return false;
  if (b.startsWith("-") || b.startsWith("/") || b.endsWith("/") || b.endsWith(".lock")) return false;
  if (b.includes("..") || b.includes("@{") || b.includes("//") || b === "@") return false;
  if (/(?:placeholder|todo|xxx|your[-_]?branch)/i.test(b)) return false;
  return true;
}

export function resolveWriteBranch({ boundBranch = null, taskId = "" } = {}) {
  const bound = typeof boundBranch === "string" ? boundBranch.trim() : "";
  if (bound && bound !== DEFAULT_BRANCH && bound !== "master" && isValidBranchName(bound)) return bound;
  return taskBranchName(taskId);
}

// Dependency order, written down (2026-12-28 13:13 retest): creating
// the task branch is the precondition of every write. This is the one
// place that establishes it — read back first, create from main only
// when missing, then read back again and confirm the head SHA before
// returning. Callers must await this before carding/executing any
// dependent write; a bound branch name alone proves nothing (the
// 12:56 suspended turn's code/task-aa6bc754a07e never existed).
// An existing branch (bound or previously created) is reused as-is.
export async function ensureWriteBranch({ env, repo, branch, task, callTool = null, findBranchImpl = null, getBranchImpl = null, createBranchImpl = null }) {
  const scope = { task: { ...task, repo, branch } };
  const toolObject = (result) => {
    if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
    const text = result?.content?.find((item) => item?.type === "text")?.text;
    if (typeof text === "string") { try { return JSON.parse(text); } catch { return { text }; } }
    return result ?? null;
  };
  const callBranchTool = async (name, args) => {
    const result = await callTool(env, name, args, scope);
    const parsed = toolObject(result);
    if (result?.isError || (parsed && typeof parsed.error === "string" && parsed.error)) {
      throw new Error(parsed?.error || "mcp_tool_error:" + name);
    }
    return parsed;
  };
  const find = findBranchImpl || (callTool
    ? async (e, r, b) => { try { const found = await callBranchTool("get_branch", { repo: r, branch: b }); return found?.commit?.sha ? found : null; } catch (err) { if (/404|not found/i.test(String(err?.message || err))) return null; throw err; } }
    : (e, r, b, s) => findBranch(e, r, b, s));
  const existing = await find(env, repo, branch, scope);
  if (existing?.commit?.sha) {
    const result = { branch, headSha: existing.commit.sha, created: false, verified: true };
    return { ...result, auditWritten: await auditEnsured(env, task, repo, result) };
  }
  const get = getBranchImpl || (callTool
    ? (e, r, b) => callBranchTool("get_branch", { repo: r, branch: b })
    : (e, r, b, s) => getBranch(e, r, b, s));
  const main = await get(env, repo, DEFAULT_BRANCH, scope);
  const mainSha = main?.commit?.sha || null;
  if (!mainSha) throw new Error("branch_base_sha_unavailable");
  const create = createBranchImpl || (callTool
    ? async (e, r, b, sha) => {
        await callBranchTool("create_branch", { repo: r, branch: b, base_ref: DEFAULT_BRANCH });
        const created = await callBranchTool("get_branch", { repo: r, branch: b });
        if (created?.commit?.sha !== sha) throw new Error("branch_base_sha_mismatch");
        return { branch: b, headSha: created.commit.sha };
      }
    : (e, r, b, sha, s) => createBranch(e, r, b, sha, s));
  const created = await create(env, repo, branch, mainSha, scope);
  const headSha = created?.headSha || null;
  if (!headSha) throw new Error("branch_create_readback_missing");
  const result = { branch, headSha, created: true, verified: true };
  return { ...result, auditWritten: await auditEnsured(env, task, repo, result) };
}

// A bound branch is dead when its PR was merged (the branch is typically
// deleted right after merge) or when the branch no longer exists upstream.
// Both cases must fall back to main instead of 404-retrying the dead ref.
export function isBranchNotFoundError(error) {
  const msg = String(error instanceof Error ? error.message : error || "");
  return /branch_not_found|branch.*\b404\b|\b404\b.*branch|reference.*not found|not_found.*ref|github_branch_http_404|get_branch.*404/i.test(msg);
}

export function buildBranchFallbackNotice({ branch, reason }) {
  if (reason === "pr_merged") {
    return "绑定的分支「" + branch + "」关联 PR 已合并，已自动回退到 main 分支继续执行；如需修改已合并内容，请重新发起任务。";
  }
  return "绑定的分支「" + branch + "」已不存在（可能已被删除），已自动回退到 main 分支继续执行。";
}

// Resolve the branch a chat turn should actually use. getBranchImpl is
// injectable for tests; production defaults to the GitHub App branch lookup.
export async function resolveLiveBoundBranch({
  env,
  repo,
  boundBranch,
  prMerged = false,
  scope = null,
  getBranchImpl = null,
}) {
  const branch = typeof boundBranch === "string" ? boundBranch.trim() : "";
  if (!branch || branch === DEFAULT_BRANCH) {
    return { branch: branch || DEFAULT_BRANCH, fellBack: false, reason: null, notice: null };
  }
  if (prMerged) {
    return {
      branch: DEFAULT_BRANCH,
      fellBack: true,
      reason: "pr_merged",
      notice: buildBranchFallbackNotice({ branch, reason: "pr_merged" }),
    };
  }
  const lookup = getBranchImpl || ((e, r, b, s) => getBranch(e, r, b, s));
  try {
    const info = await lookup(env, repo, branch, scope);
    const sha = info?.commit?.sha;
    if (typeof sha === "string" && sha) {
      return { branch, fellBack: false, reason: null, notice: null };
    }
    return {
      branch: DEFAULT_BRANCH,
      fellBack: true,
      reason: "branch_not_found",
      notice: buildBranchFallbackNotice({ branch, reason: "branch_not_found" }),
    };
  } catch (err) {
    if (isBranchNotFoundError(err)) {
      return {
        branch: DEFAULT_BRANCH,
        fellBack: true,
        reason: "branch_not_found",
        notice: buildBranchFallbackNotice({ branch, reason: "branch_not_found" }),
      };
    }
    // Transient lookup failures must not silently rebind the conversation to
    // main; keep the bound branch and let the caller surface the real error.
    return { branch, fellBack: false, reason: "lookup_failed", notice: null, error: err };
  }
}
