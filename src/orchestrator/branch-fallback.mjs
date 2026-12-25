import { getBranch } from "../tools/github.mjs";

export const DEFAULT_BRANCH = "main";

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
