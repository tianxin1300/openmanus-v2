import { githubAppAccess, githubAppAccessForTask } from "../orchestrator/github-app.mjs";

const REPO_PART_RE = /^[A-Za-z0-9_.-]+$/;
function fail(message) { throw new Error(message); }

export function isValidRepoFormat(repo) {
  if (typeof repo !== "string" || !repo) return false;
  const parts = repo.split("/");
  return parts.length === 2 && parts.every((p) => REPO_PART_RE.test(p) && p !== "." && p !== "..");
}

async function rpcMcp(env, method, params = {}) {
  if (!env?.MY_GITHUB_MCP || typeof env.MY_GITHUB_MCP.fetch !== "function") fail("github_mcp_service_binding_missing");
  if (typeof env.MCP_DISPATCH_TOKEN !== "string" || !env.MCP_DISPATCH_TOKEN) fail("github_mcp_service_token_missing");
  const id = crypto.randomUUID();
  const response = await env.MY_GITHUB_MCP.fetch(new Request("https://my-github-mcp.internal/mcp", {
    method: "POST",
    redirect: "manual",
    headers: {
      Authorization: "Bearer " + env.MCP_DISPATCH_TOKEN,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  }));
  if (response.status >= 300 && response.status < 400) fail("github_mcp_redirect_rejected_http_" + response.status);
  if (!response.ok) fail("github_mcp_http_" + response.status);
  let payload;
  try { payload = await response.json(); } catch { fail("github_mcp_invalid_json"); }
  if (payload?.jsonrpc !== "2.0" || payload.id !== id) fail("github_mcp_rpc_response_mismatch");
  if (payload.error) fail("github_mcp_tool_error:" + String(payload.error.message || "unknown").slice(0, 240));
  return payload.result;
}

export async function listMcpTools(env) {
  const result = await rpcMcp(env, "tools/list", {});
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  return tools.map((t) => ({
    name: String(t?.name || ""),
    description: String(t?.description || "").slice(0, 220),
  })).filter((t) => t.name);
}

async function callMcp(env, name, args) {
  const result = await rpcMcp(env, "tools/call", { name, arguments: args });
  if (!result || result.isError) fail("github_mcp_tool_failed:" + String(result?.content?.[0]?.text || "empty_result").slice(0, 240));
  return result;
}

function resultObject(result) {
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = result.content?.find((item) => item.type === "text")?.text;
  if (typeof text !== "string") return result;
  try { return JSON.parse(text); } catch { return text; }
}

function resultText(result) {
  const text = result.content?.find((item) => item.type === "text")?.text;
  if (typeof text === "string") return text;
  if (typeof result === "string") return result;
  return JSON.stringify(result);
}

async function validRepo(env, repo, scope = null) {
  if (!isValidRepoFormat(repo)) fail("invalid_repository");
  if (!scope || typeof scope !== "object") fail("repository_authorization_scope_required");
  if (scope.task) {
    const access = await githubAppAccessForTask(env, scope.task, repo);
    if (!access?.ok) fail(access?.reason || "repository_not_authorized");
    return;
  }
  if (scope.user) {
    const access = await githubAppAccess(env, scope.user, repo);
    if (!access?.ok) fail(access?.reason || "repository_not_authorized");
    return;
  }
  if (Array.isArray(scope.authorizedRepos) || scope.authorizedRepos instanceof Set) {
    const allowed = scope.authorizedRepos instanceof Set ? scope.authorizedRepos : new Set(scope.authorizedRepos);
    if (!allowed.has(repo)) fail("repository_not_authorized");
    return;
  }
  fail("repository_authorization_scope_required");
}

function validPath(path) {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\\") || path.split("/").includes("..")) fail("invalid_repository_path");
}

export async function getBranch(env, repo, branch, scope) {
  await validRepo(env, repo, scope);
  return resultObject(await callMcp(env, "get_branch", { repo, branch }));
}

async function repositoryTree(env, repo, commitSha) {
  const commit = resultObject(await callMcp(env, "get_commit", { repo, ref: commitSha }));
  const treeSha = commit?.tree?.sha || commit?.commit?.tree?.sha;
  if (typeof treeSha !== "string" || !treeSha) fail("github_commit_tree_missing");
  const tree = resultObject(await callMcp(env, "get_tree", { repo, tree_sha: treeSha, recursive: true }));
  if (tree?.truncated) fail("repository_tree_truncated");
  if (!Array.isArray(tree?.tree)) fail("github_repository_tree_missing");
  return tree.tree.filter((item) => item.type === "blob").map((item) => ({
    path: item.path, sha: item.sha, size: item.size || 0, mode: item.mode,
  }));
}

export async function listRepositoryFiles(env, repo, commitSha, scope) {
  await validRepo(env, repo, scope);
  return (await repositoryTree(env, repo, commitSha)).slice(0, 500).map(({ path, size }) => ({ path, size }));
}

async function readFile(env, repo, ref, path) {
  const result = await callMcp(env, "get_file", { repo, path, branch: ref });
  return resultText(result);
}

export async function readRepositoryFiles(env, repo, commitSha, paths, scope) {
  await validRepo(env, repo, scope);
  if (!Array.isArray(paths) || paths.length > 8) fail("read_path_limit_exceeded");
  const tree = await repositoryTree(env, repo, commitSha);
  const result = [];
  for (const path of [...new Set(paths)]) {
    validPath(path);
    const entry = tree.find((item) => item.path === path);
    if (!entry) fail("file_not_found:" + path);
    if (entry.size > 160000) fail("file_context_limit_exceeded:" + path);
    const content = await readFile(env, repo, commitSha, path);
    result.push({ path, content });
  }
  if (result.reduce((n, file) => n + file.content.length, 0) > 240000) fail("total_context_limit_exceeded");
  return result;
}

export async function createBranch(env, repo, branch, sha, scope) {
  await validRepo(env, repo, scope);
  if (branch === "main" || branch.startsWith("main/")) fail("protected_branch_write_denied");
  const main = await getBranch(env, repo, "main", scope);
  if (main?.commit?.sha !== sha) fail("main_head_changed_before_branch_creation");
  await callMcp(env, "create_branch", { repo, branch, base_ref: "main" });
  const created = await getBranch(env, repo, branch, scope);
  if (created?.commit?.sha !== sha) fail("branch_base_sha_mismatch");
  return { branch, headSha: created.commit.sha };
}

const UTF8_ENC = new TextEncoder();
export const MAX_SINGLE_WRITE_BYTES = 256 * 1024;
export function isProseMarkdownPath(path) {
  return /\.(?:md|markdown)$/i.test(String(path || ""));
}
export function splitUtf8Chunks(text, maxBytes = MAX_SINGLE_WRITE_BYTES) {
  const input = String(text ?? "");
  const limit = Math.max(16, Number(maxBytes) || MAX_SINGLE_WRITE_BYTES);
  if (UTF8_ENC.encode(input).byteLength <= limit) return [input];
  const chunks = [];
  let buf = "", bytes = 0;
  for (const ch of input) {
    const cb = UTF8_ENC.encode(ch).byteLength;
    if (buf && bytes + cb > limit) { chunks.push(buf); buf = ch; bytes = cb; }
    else { buf += ch; bytes += cb; }
  }
  if (buf) chunks.push(buf);
  return chunks;
}
function findUniqueSuffixAnchor(content, cursor, path) {
  for (let len = 64; len <= Math.min(cursor, 16384); len *= 2) {
    const tail = content.slice(cursor - len, cursor);
    if (content.split(tail).length - 1 === 1) return tail;
  }
  fail("chunk_anchor_not_unique:" + path);
}
async function advanceBranch(env, repo, branch, scope, expectedSha) {
  const next = await getBranch(env, repo, branch, scope);
  if (!next?.commit?.sha || next.commit.sha === expectedSha) fail("github_mcp_write_did_not_advance_branch");
  return next.commit.sha;
}
export async function patchFiles(env, repo, baseSha, branch, patches, scope, options = {}) {
  await validRepo(env, repo, scope);
  if (branch === "main" || branch.startsWith("main/")) fail("protected_branch_write_denied");
  if (!Array.isArray(patches) || patches.length < 1 || patches.length > 20) fail("patch_count_out_of_range");
  const chunkBytes = Math.min(MAX_SINGLE_WRITE_BYTES, Number(options.chunkBytes) || MAX_SINGLE_WRITE_BYTES);
  const seen = new Set(), changes = [];
  let expectedSha = baseSha;
  for (const patch of patches) {
    validPath(patch.path);
    if (seen.has(patch.path)) fail("duplicate_patch_path:" + patch.path);
    seen.add(patch.path);
    const current = await getBranch(env, repo, branch, scope);
    if (current?.commit?.sha !== expectedSha) fail("branch_head_conflict:" + branch);
    let before = "";
    if (patch.action !== "create") {
      try { before = await readFile(env, repo, branch, patch.path); }
      catch (err) {
        if (isFileNotFoundError(err)) throw new Error((await describeMissingFile(env, repo, branch, patch.path, scope)).message);
        throw err;
      }
    }
    if (patch.action === "create") {
      if (typeof patch.content !== "string") fail("patch_content_required:" + patch.path);
      const chunks = splitUtf8Chunks(patch.content, chunkBytes);
      await callMcp(env, "create_file", {
        repo, path: patch.path, content: chunks[0], branch,
        message: "feat: implement task file change",
      });
      expectedSha = await advanceBranch(env, repo, branch, scope, expectedSha);
      let written = chunks[0];
      for (let i = 1; i < chunks.length; i++) {
        const anchor = findUniqueSuffixAnchor(written, written.length, patch.path);
        await callMcp(env, "patch_file", {
          repo, branch, path: patch.path, search: anchor, replace: anchor + chunks[i],
          message: "feat: append chunk " + (i + 1) + "/" + chunks.length,
        });
        expectedSha = await advanceBranch(env, repo, branch, scope, expectedSha);
        written += chunks[i];
      }
    } else if (patch.action === "patch") {
      if (typeof patch.search !== "string" || !patch.search || typeof patch.replace !== "string") fail("exact_search_and_replace_required:" + patch.path);
      const count = before.split(patch.search).length - 1;
      if (count !== 1) fail("patch_match_count_" + count + ":" + patch.path);
      const chunks = splitUtf8Chunks(patch.replace, chunkBytes);
      await callMcp(env, "patch_file", {
        repo, branch, path: patch.path, search: patch.search, replace: chunks[0],
        message: "feat: implement task file change",
      });
      expectedSha = await advanceBranch(env, repo, branch, scope, expectedSha);
      const matchAt = before.indexOf(patch.search);
      let written = before.slice(0, matchAt) + chunks[0] + before.slice(matchAt + patch.search.length);
      let cursor = matchAt + chunks[0].length;
      for (let i = 1; i < chunks.length; i++) {
        const anchor = findUniqueSuffixAnchor(written, cursor, patch.path);
        await callMcp(env, "patch_file", {
          repo, branch, path: patch.path, search: anchor, replace: anchor + chunks[i],
          message: "feat: append chunk " + (i + 1) + "/" + chunks.length,
        });
        expectedSha = await advanceBranch(env, repo, branch, scope, expectedSha);
        written = written.slice(0, cursor) + chunks[i] + written.slice(cursor);
        cursor += chunks[i].length;
      }
    } else if (patch.action === "delete") {
      await callMcp(env, "delete_file", {
        repo, path: patch.path, branch,
        message: "chore: delete file per task",
      });
      expectedSha = await advanceBranch(env, repo, branch, scope, expectedSha);
      const truncated = before.length > 18000;
      changes.push({ path: patch.path, status: "deleted", before: before.slice(0, 18000), after: "", ...(truncated ? { truncated: true } : {}) });
      continue;
    } else fail("unsupported_patch_action");
    const after = await readFile(env, repo, branch, patch.path);
    const lines = after ? after.split(/\r?\n/).length - (after.endsWith("\n") ? 1 : 0) : 0;
    if (!isProseMarkdownPath(patch.path) && lines > 500) fail("file_line_limit_exceeded:" + patch.path + ":" + lines);
    if (/\bgh[pousr]_[A-Za-z0-9]{30,}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(after)) fail("secret_pattern_detected:" + patch.path);
    const truncated = before.length > 18000 || after.length > 18000;
    changes.push({ path: patch.path, status: patch.action === "create" ? "added" : "modified", before: before.slice(0, 18000), after: after.slice(0, 18000), ...(truncated ? { truncated: true } : {}) });
  }
  return { headSha: expectedSha, changes };
}

export async function waitForChecks(env, repo, sha, scope) {
  await validRepo(env, repo, scope);
  for (let attempt = 0; attempt < 60; attempt++) {
    const listing = resultObject(await callMcp(env, "list_runs", { repo, head_sha: sha, per_page: 10, page: 1 }));
    const runs = Array.isArray(listing) ? listing : listing?.workflow_runs || listing?.runs || [];
    const run = runs.find((item) => item.head_sha === sha);
    if (run?.status === "completed") {
      if (run.conclusion !== "success") fail("ci_failed:" + (run.html_url || "run_url_unavailable") + ":" + run.conclusion);
      const jobsResult = resultObject(await callMcp(env, "list_run_jobs", { repo, run_id: run.id, filter: "latest", per_page: 100, page: 1 }));
      const jobs = Array.isArray(jobsResult) ? jobsResult : jobsResult?.jobs || [];
      const hasSuccess = jobs.some((job) => job.conclusion === "success");
      const hasBadJob = jobs.some((job) => job.status !== "completed" || (job.conclusion !== "success" && job.conclusion !== "skipped"));
      if (!jobs.length || !hasSuccess || hasBadJob) fail("ci_jobs_not_all_success:" + (run.html_url || "run_url_unavailable"));
      return { runId: run.id, runUrl: run.html_url, artifacts: [] };
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  fail("ci_run_timeout_or_not_found");
}

export async function findBranch(env, repo, branch, scope) {
  await validRepo(env, repo, scope);
  try {
    const existing = resultObject(await callMcp(env, "get_branch", { repo, branch }));
    return existing?.commit?.sha ? existing : null;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/404|not found|branch not found/i.test(msg)) return null;
    throw error;
  }
}

export async function findOpenPullRequest(env, repo, branch, base = "main", scope) {
  await validRepo(env, repo, scope);
  const owner = repo.split("/")[0];
  const raw = resultObject(await callMcp(env, "list_prs", {
    repo, state: "open", head: owner + ":" + branch, base, per_page: 20, page: 1,
  }));
  const list = Array.isArray(raw) ? raw : raw?.pull_requests || raw?.items || [];
  const match = list.find((item) => {
    if (!item || !Number.isInteger(item.number) || typeof item.html_url !== "string" || !item.html_url) return false;
    if (item.state && item.state !== "open") return false;
    if (item.head?.ref && item.head.ref !== branch) return false;
    if (item.base?.ref && item.base.ref !== base) return false;
    return true;
  });
  return match ? { ...match, reused: true } : null;
}

export async function createPullRequest(env, repo, branch, title, body, base = "main", scope) {
  await validRepo(env, repo, scope);
  const existing = await findOpenPullRequest(env, repo, branch, base, scope);
  if (existing) return existing;
  const result = resultObject(await callMcp(env, "create_pr", { repo, title, head: branch, base, body, draft: false }));
  if (!result?.html_url || !Number.isInteger(result.number)) fail("github_mcp_pull_request_response_invalid");
  return result;
}

const DOC_ONLY_PATH = /^(?:docs\/.*|[^/]+\.(?:md|mdx|txt))$/i;

export function requiresDeployment(paths) {
  const list = Array.isArray(paths) ? paths.map((p) => String(p || "").trim()).filter(Boolean) : [];
  if (!list.length) return false;
  return list.some((p) => !DOC_ONLY_PATH.test(p));
}

export async function listPullRequestFiles(env, repo, prNumber, scope) {
  await validRepo(env, repo, scope);
  if (!Number.isInteger(prNumber) || prNumber < 1) fail("invalid_pr_number");
  const raw = resultObject(await callMcp(env, "list_pr_files", { repo, pr_number: prNumber, per_page: 100, page: 1 }));
  const files = Array.isArray(raw) ? raw : raw?.files || raw?.items || [];
  return files.map((f) => String(f?.filename || f?.path || "")).filter(Boolean);
}

export async function mergePullRequest(env, repo, prNumber, options = {}, scope) {
  await validRepo(env, repo, scope);
  if (!Number.isInteger(prNumber) || prNumber < 1) fail("invalid_pr_number");
  const args = { repo, pr_number: prNumber, merge_method: options.mergeMethod || "squash" };
  if (typeof options.sha === "string" && options.sha) args.sha = options.sha;
  if (typeof options.commitTitle === "string" && options.commitTitle) args.commit_title = options.commitTitle;
  const result = resultObject(await callMcp(env, "merge_pr", args));
  if (!result?.merged || typeof result.sha !== "string" || !result.sha) {
    fail("github_mcp_pull_request_merge_failed:" + String(result?.message || "not_merged").slice(0, 180));
  }
  return { merged: true, sha: result.sha, message: String(result.message || "Pull Request successfully merged") };
}

export async function listAllRepositoryBlobs(env, repo, commitSha, scope) {
  await validRepo(env, repo, scope);
  return repositoryTree(env, repo, commitSha);
}

export async function readRepositoryFileContent(env, repo, commitSha, path, options = {}, scope) {
  await validRepo(env, repo, scope);
  validPath(path);
  const content = await readFile(env, repo, commitSha, path);
  const hasPaging = options && (Number.isFinite(options.offset) || Number.isFinite(options.limit));
  if (!hasPaging && content.length > 160000) fail("file_context_limit_exceeded:" + path);
  const totalBytes = new TextEncoder().encode(content).length;
  if (!hasPaging) {
    return { repo, ref: commitSha, path, content, totalBytes, totalChars: content.length, offset: 0, limit: content.length, truncated: false };
  }
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const limit = Math.min(200000, Math.max(1, Math.floor(Number(options.limit) || 64000)));
  const sliced = content.slice(offset, offset + limit);
  const truncated = offset + sliced.length < content.length;
  return {
    repo,
    ref: commitSha,
    path,
    content: sliced,
    totalBytes,
    totalChars: content.length,
    offset,
    limit,
    nextOffset: truncated ? offset + sliced.length : null,
    truncated,
  };
}

export function isFileNotFoundError(error) {
  const msg = String(error instanceof Error ? error.message : error || "");
  return /github_read_failed_http_404|file_not_found|http_404|\b404\b/i.test(msg);
}

export async function describeMissingFile(env, repo, ref, path, scope) {
  const matches = [];
  const taskBranch = scope?.task?.branch || scope?.task?.inheritBranch || null;
  const taskPr = scope?.task?.pr || null;
  if (taskBranch && taskBranch !== ref && Array.isArray(scope?.task?.diff) && scope.task.diff.some((d) => d?.path === path)) {
    matches.push({ number: taskPr?.number || null, branch: taskBranch, url: taskPr?.url || null });
  }
  if (!matches.length) {
    try {
      const raw = resultObject(await callMcp(env, "list_prs", { repo, state: "open", per_page: 10, page: 1 }));
      const list = Array.isArray(raw) ? raw : raw?.pull_requests || raw?.items || [];
      for (const pr of list.slice(0, 10)) {
        if (!Number.isInteger(pr?.number) || !pr?.head?.ref || pr.head.ref === ref) continue;
        try {
          const files = await listPullRequestFiles(env, repo, pr.number, scope);
          if (files.includes(path)) {
            matches.push({ number: pr.number, branch: pr.head.ref, url: pr.html_url || null });
            break;
          }
        } catch {}
      }
    } catch {}
  }
  if (matches.length) {
    const hit = matches[0];
    const prLabel = hit.number ? "开放 PR #" + hit.number : "关联任务";
    return {
      foundInPullRequest: hit,
      message: "当前分支「" + ref + "」上找不到文件「" + path + "」，该文件位于" + prLabel + "（分支「" + hit.branch + "」）。系统将按 当前分支 → 父任务分支 → 开放 PR → main 顺序自动定位该文件。",
    };
  }
  return {
    foundInPullRequest: null,
    message: "当前分支「" + ref + "」及开放 PR 分支中均未找到文件「" + path + "」。请确认文件路径是否正确，或在对应分支上先创建该文件。",
  };
}

export async function locateFileAcrossCandidates(env, repo, path, scope, opts = {}) {
  await validRepo(env, repo, scope);
  validPath(path);
  const searched = [];
  const tryBranch = async (branchName, source, pr = null) => {
    if (!branchName || searched.some((x) => x.branch === branchName)) return null;
    searched.push({ branch: branchName, source, prNumber: pr?.number || null });
    try {
      const b = await getBranch(env, repo, branchName, scope);
      const sha = b?.commit?.sha;
      if (!sha) return null;
      const content = await readFile(env, repo, sha, path);
      return { found: true, branch: branchName, headSha: sha, source, pr, content, switched: branchName !== opts.currentBranch };
    } catch (err) {
      if (isFileNotFoundError(err)) return null;
      return null;
    }
  };
  const h1 = await tryBranch(opts.currentBranch, "current", null);
  if (h1) return h1;
  const h2 = await tryBranch(opts.parentBranch, "parent", opts.parentPr || null);
  if (h2) return h2;
  try {
    const raw = resultObject(await callMcp(env, "list_prs", { repo, state: "open", per_page: 20, page: 1 }));
    const list = Array.isArray(raw) ? raw : raw?.pull_requests || raw?.items || [];
    const preferred = Number(opts.preferredPrNumber) || 0;
    const ordered = [...list].sort((a, b) => (a?.number === preferred ? -1 : b?.number === preferred ? 1 : 0));
    for (const pr of ordered) {
      if (!Number.isInteger(pr?.number) || !pr?.head?.ref) continue;
      if (preferred && pr.number !== preferred) {
        try {
          const files = await listPullRequestFiles(env, repo, pr.number, scope);
          if (!files.includes(path)) continue;
        } catch { continue; }
      }
      const hit = await tryBranch(pr.head.ref, "open_pr", { number: pr.number, url: pr.html_url || null, merged: false });
      if (hit) return hit;
    }
  } catch {}
  const h4 = await tryBranch("main", "main", null);
  if (h4) return h4;
  return { found: false, searched };
}
