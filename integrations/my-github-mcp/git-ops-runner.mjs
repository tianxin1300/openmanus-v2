import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const SHA_RE = /^[0-9a-f]{40}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,160}$/;
const OPERATIONS = new Set(["rebase", "merge", "continue"]);

function branch(value, field) {
  if (typeof value !== "string" || !BRANCH_RE.test(value) || value.startsWith("-") ||
      value.split("/").some(part => !part || part === "." || part === "..") || value.includes("//")) {
    throw new Error("invalid_" + field);
  }
  return value;
}

function git(cwd, args, extraEnv = {}) {
  const safeEnv = { ...process.env };
  for (const key of Object.keys(safeEnv)) {
    if (/(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)/i.test(key)) delete safeEnv[key];
  }
  const result = spawnSync("git", args, {
    cwd, encoding: "utf8", maxBuffer: 2 * 1024 * 1024,
    env: { ...safeEnv, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...extraEnv }
  });
  return { code: result.status ?? 1, stdout: String(result.stdout || "").trim(), stderr: String(result.stderr || "").trim() };
}

function requireGit(cwd, args, code) {
  const result = git(cwd, args);
  if (result.code !== 0) throw new Error(code + ":" + result.stderr.slice(0, 240));
  return result.stdout;
}

function conflicts(cwd) {
  const result = git(cwd, ["diff", "--name-only", "--diff-filter=U"]);
  if (result.code !== 0) throw new Error("conflict_file_discovery_failed");
  return result.stdout ? result.stdout.split("\n").filter(Boolean).sort() : [];
}

function validateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("git_ops_input_invalid");
  const required = ["repo", "source_branch", "target_branch", "pr_number", "operation", "expected_head_sha", "request_id"];
  if (Object.keys(input).some(key => ![...required, "resolutions"].includes(key)) || required.some(key => input[key] === undefined)) {
    throw new Error("git_ops_input_schema_invalid");
  }
  if (input.repo !== "tianxin1300/openmanus-v2") throw new Error("git_ops_repository_denied");
  const source = branch(input.source_branch, "source_branch");
  const target = branch(input.target_branch, "target_branch");
  if (["main", "master"].includes(source.toLowerCase())) throw new Error("main_source_branch_forbidden");
  if (source === target) throw new Error("source_and_target_must_differ");
  if (!OPERATIONS.has(input.operation)) throw new Error("git_ops_operation_not_allowlisted");
  if (!Number.isSafeInteger(input.pr_number) || input.pr_number < 1) throw new Error("invalid_pr_number");
  if (!SHA_RE.test(String(input.expected_head_sha || ""))) throw new Error("invalid_expected_head_sha");
  if (!/^mcp-[0-9a-f]{48}$/.test(String(input.request_id || ""))) throw new Error("invalid_request_id");
  const resolutions = input.resolutions ?? [];
  if (!Array.isArray(resolutions) || resolutions.length > 50) throw new Error("git_ops_resolutions_invalid");
  const seen = new Set();
  for (const item of resolutions) {
    if (!item || typeof item !== "object" || Object.keys(item).sort().join(",") !== "path,strategy" ||
        typeof item.path !== "string" || !item.path || item.path.startsWith("/") ||
        item.path.split("/").some(part => !part || part === "." || part === "..") ||
        item.path.split("/").includes(".git") || !["ours", "theirs"].includes(item.strategy) || seen.has(item.path)) {
      throw new Error("git_ops_resolution_invalid");
    }
    seen.add(item.path);
  }
  if (input.operation !== "continue" && resolutions.length) throw new Error("resolutions_only_allowed_for_continue");
  return { ...input, source_branch: source, target_branch: target, resolutions };
}

async function verifyPullRequest(input, token, fetchImpl) {
  if (!token) throw new Error("github_token_unavailable");
  const response = await fetchImpl("https://api.github.com/repos/" + input.repo + "/pulls/" + input.pr_number, {
    headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "openmanus-v2-git-ops-runner" }
  });
  if (!response.ok) throw new Error("pull_request_lookup_failed_http_" + response.status);
  const pr = await response.json();
  if (pr.state !== "open" || pr.merged_at) throw new Error("source_pull_request_not_open");
  if (pr.head?.ref !== input.source_branch || pr.base?.ref !== input.target_branch ||
      pr.head?.repo?.full_name !== input.repo || pr.base?.repo?.full_name !== input.repo) {
    throw new Error("source_branch_not_matching_open_same_repo_pr");
  }
  if (String(pr.head?.sha || "").toLowerCase() !== input.expected_head_sha) throw new Error("source_head_sha_changed");
  return pr;
}

function abortOperation(cwd, operation) {
  if (operation === "continue" || operation === "rebase") git(cwd, ["rebase", "--abort"]);
  else git(cwd, ["merge", "--abort"]);
}

function applyExplicitResolutions(cwd, files, resolutions, resolvedPaths) {
  const byPath = new Map(resolutions.map(item => [item.path, item.strategy]));
  if (files.some(path => !byPath.has(path))) return false;
  for (const path of files) {
    const result = git(cwd, ["checkout", "--" + byPath.get(path), "--", path]);
    if (result.code !== 0) throw new Error("explicit_conflict_resolution_failed:" + path);
    const staged = git(cwd, ["add", "--", path]);
    if (staged.code !== 0) throw new Error("conflict_stage_failed:" + path);
    resolvedPaths.add(path);
  }
  return true;
}

const POST_PUSH_PR_VERIFY_ATTEMPTS = 12;
const POST_PUSH_PR_VERIFY_DELAY_MS = 1000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// GitHub's REST PR view is eventually consistent after a force-push: the
// ref (verified via ls-remote above) updates immediately, but
// GET /pulls/{n}.head.sha can lag for a few seconds (observed on PR #105,
// run 51848504617, where the rebase had already pushed successfully yet the
// single immediate read-back still returned the pre-push head). Poll with a
// bounded budget instead of failing the whole operation on the first stale
// read; a persistent mismatch still fails closed with the same error code.
async function verifyPostPushPullRequestHead(input, token, fetchImpl, newHead, { attempts = POST_PUSH_PR_VERIFY_ATTEMPTS, delayMs = POST_PUSH_PR_VERIFY_DELAY_MS, sleepImpl = sleep } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const prResponse = await fetchImpl("https://api.github.com/repos/" + input.repo + "/pulls/" + input.pr_number, {
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "openmanus-v2-git-ops-runner" }
      });
      if (!prResponse.ok) throw new Error("post_push_pr_verification_failed_http_" + prResponse.status);
      const updatedPr = await prResponse.json();
      if (updatedPr.state === "open" && updatedPr.head?.ref === input.source_branch &&
          String(updatedPr.head?.sha || "").toLowerCase() === String(newHead).toLowerCase()) {
        return updatedPr;
      }
      lastError = new Error("post_push_pr_head_verification_failed");
    } catch (error) {
      // Transient HTTP errors (5xx / network) are retried within the same
      // bounded budget; the last error is rethrown if the budget expires.
      lastError = error;
    }
    if (attempt < attempts) await sleepImpl(delayMs);
  }
  throw lastError || new Error("post_push_pr_head_verification_failed");
}

export async function executeGitOps({ input: rawInput, cwd = process.cwd(), token, runId = null, fetchImpl = fetch, postPushVerify = {} }) {
  const input = validateInput(rawInput);
  await verifyPullRequest(input, token, fetchImpl);
  const currentBranch = requireGit(cwd, ["branch", "--show-current"], "source_branch_read_failed");
  if (currentBranch !== input.source_branch) throw new Error("checked_out_source_branch_mismatch");
  const currentHead = requireGit(cwd, ["rev-parse", "HEAD"], "source_head_read_failed");
  if (currentHead !== input.expected_head_sha) throw new Error("source_head_sha_changed_before_execution");
  requireGit(cwd, ["fetch", "--no-tags", "origin", input.target_branch], "target_branch_fetch_failed");
  const targetRef = "FETCH_HEAD";
  const targetSha = requireGit(cwd, ["rev-parse", targetRef], "target_head_read_failed");
  let operationResult;
  let resolvedPaths = [];
  if (input.operation === "merge") {
    const result = git(cwd, ["merge", "--no-edit", targetRef]);
    if (result.code !== 0) {
      const files = conflicts(cwd);
      abortOperation(cwd, "merge");
      if (files.length) return { status: "conflict_aborted", request_id: input.request_id, repository: input.repo, operation: input.operation, source_branch: input.source_branch, target_branch: input.target_branch, pr_number: input.pr_number, old_head: currentHead, target_head: targetSha, new_head: currentHead, conflict_files: files, resolved_paths: [], run_id: runId, push_result: "not_attempted" };
      throw new Error("git_merge_failed:" + result.stderr.slice(0, 240));
    }
    operationResult = "merged";
  } else {
    let rebase = git(cwd, ["rebase", targetRef]);
    let iterations = 0;
    const resolvedPathSet = new Set();
    while (rebase.code !== 0) {
      const files = conflicts(cwd);
      if (!files.length) {
        abortOperation(cwd, "rebase");
        throw new Error("git_rebase_failed_without_conflict_files");
      }
      let resolved = false;
      try {
        resolved = input.operation === "continue" && iterations < 20 && applyExplicitResolutions(cwd, files, input.resolutions, resolvedPathSet);
      } catch (error) {
        abortOperation(cwd, "rebase");
        throw error;
      }
      if (!resolved) {
        abortOperation(cwd, "rebase");
        return { status: "conflict_aborted", request_id: input.request_id, repository: input.repo, operation: input.operation, source_branch: input.source_branch, target_branch: input.target_branch, pr_number: input.pr_number, old_head: currentHead, target_head: targetSha, new_head: currentHead, conflict_files: files, resolved_paths: [...resolvedPathSet].sort(), run_id: runId, push_result: "not_attempted" };
      }
      rebase = git(cwd, ["-c", "core.editor=true", "rebase", "--continue"]);
      iterations += 1;
      if (rebase.code !== 0 && !conflicts(cwd).length) {
        abortOperation(cwd, "rebase");
        throw new Error("git_rebase_continue_failed:" + rebase.stderr.slice(0, 240));
      }
    }
    operationResult = input.operation === "continue" ? "rebased_with_explicit_resolutions" : "rebased";
    resolvedPaths = [...resolvedPathSet].sort();
  }
  const newHead = requireGit(cwd, ["rev-parse", "HEAD"], "new_head_read_failed");
  await verifyPullRequest(input, token, fetchImpl);
  const auth = Buffer.from("x-access-token:" + token).toString("base64");
  const pushArgs = ["push", "--force-with-lease=refs/heads/" + input.source_branch + ":" + input.expected_head_sha,
    "origin", "HEAD:refs/heads/" + input.source_branch];
  const push = git(cwd, pushArgs, {
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraheader",
    GIT_CONFIG_VALUE_0: "AUTHORIZATION: basic " + auth
  });
  if (push.code !== 0) throw new Error("source_branch_push_failed:" + push.stderr.slice(0, 240));
  const remoteHead = requireGit(cwd, ["ls-remote", "origin", "refs/heads/" + input.source_branch], "pushed_head_verification_failed").split(/\s+/)[0];
  if (remoteHead !== newHead) throw new Error("pushed_head_mismatch");
  await verifyPostPushPullRequestHead(input, token, fetchImpl, newHead, postPushVerify);
  return { status: "success", request_id: input.request_id, repository: input.repo, operation: input.operation, operation_result: operationResult, source_branch: input.source_branch, target_branch: input.target_branch, old_head: currentHead, target_head: targetSha, new_head: newHead, conflict_files: [], resolved_paths: resolvedPaths, run_id: runId, push_result: "pushed_and_verified", pr_number: input.pr_number };
}

export async function main(env = process.env) {
  const input = JSON.parse(env.GIT_OPS_INPUT || "null");
  const result = await executeGitOps({ input, cwd: process.cwd(), token: env.GITHUB_TOKEN, runId: env.GITHUB_RUN_ID || null });
  const serialized = JSON.stringify(result);
  if (env.GIT_OPS_RESULT_PATH) writeFileSync(env.GIT_OPS_RESULT_PATH, serialized + "\n", { mode: 0o600 });
  console.log("GIT_OPS_RESULT_JSON=" + serialized);
  if (result.new_head) console.log("HEAD_SHA=" + result.new_head);
  console.log("PUSH_RESULT=" + result.push_result);
  return result;
}

if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  main().catch(error => {
    console.error("GIT_OPS_ERROR=" + String(error?.message || "git_ops_failed").slice(0, 300));
    process.exitCode = 1;
  });
}
