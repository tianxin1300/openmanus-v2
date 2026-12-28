// Deterministic write-operation reporting + human tool labels.
//
// Invariant 1/4/7: branch, files, commit SHA and readback outcome are
// server facts. The final report for a write is assembled here from
// execution/readback evidence only — the model never narrates (and
// never gets to omit) the SHA. Model/system prose that reaches the
// user body also passes humanizeToolNamesInText so raw tool names
// (create_file, workspace_exec, ...) never show bare; audit records
// and folded detail keep the original names untouched.

export const TOOL_HUMAN_LABELS = Object.freeze({
  workspace_exec: "执行命令",
  create_file: "创建文件",
  update_file: "修改文件",
  patch_file: "修改文件",
  batch_patch: "批量修改文件",
  move_file: "移动文件",
  delete_file: "删除文件",
  create_branch: "创建分支",
  delete_branch: "删除分支",
  update_ref: "更新引用",
  get_branch: "查看分支",
  list_branches: "列出分支",
  get_file: "读取文件",
  get_file_range: "读取文件片段",
  list_directory: "列出目录",
  search_code: "搜索代码",
  search_code_context: "搜索代码上下文",
  search_repos: "搜索仓库",
  get_commit: "查看提交",
  list_commits: "列出提交",
  compare_commits: "比较提交",
  list_file_commits: "查看文件提交记录",
  get_tree: "查看目录树",
  get_repo: "查看仓库",
  list_repos: "列出仓库",
  get_pr: "查看 PR",
  list_prs: "列出 PR",
  create_pr: "创建 PR",
  update_pr: "更新 PR",
  close_pr: "关闭 PR",
  merge_pr: "合并 PR",
  get_pr_diff: "查看 PR 改动",
  list_pr_files: "列出 PR 文件",
  list_pr_reviews: "列出 PR 评审",
  add_pr_comment: "评论 PR",
  create_pr_review: "评审 PR",
  get_issue: "查看 Issue",
  list_issues: "列出 Issue",
  create_issue: "创建 Issue",
  update_issue: "更新 Issue",
  close_issue: "关闭 Issue",
  add_issue_comment: "评论 Issue",
  list_runs: "列出运行记录",
  get_run: "查看运行记录",
  list_run_jobs: "列出运行任务",
  get_job_logs: "查看任务日志",
  cancel_run: "取消运行",
  rerun_run: "重新运行",
  rerun_failed_jobs: "重跑失败任务",
  dispatch_workflow: "触发工作流",
  list_workflows: "列出工作流",
  get_check_status: "查看检查状态",
  create_blob: "创建文件对象",
  create_tree: "创建目录树",
  create_commit: "创建提交",
  blob_upload_start: "开始上传文件内容",
  blob_upload_append: "上传文件内容",
  blob_upload_finalize: "完成文件内容上传",
  create_tag: "创建标签",
  list_tags: "列出标签",
  create_release: "创建发布",
  list_releases: "列出发布",
  get_release: "查看发布",
  download_artifact: "下载构建产物",
  get_rate_limit: "查看调用额度",
  get_token_permissions: "查看令牌权限",
  get_branch_protection: "查看分支保护",
  get_task_status: "查看任务状态",
  codespaces_list: "列出云端工作区",
  direct_main_write: "直写主分支",
  set_secret: "设置密钥",
  delete_secret: "删除密钥",
  list_secret_names: "列出密钥名称",
  set_variable: "设置变量",
  delete_variable: "删除变量",
  list_variable_names: "列出变量名称",
  readback: "重新确认",
});

export function humanToolLabel(toolName) {
  return TOOL_HUMAN_LABELS[String(toolName || "").trim()] || "仓库操作";
}

const TOOL_NAME_RE = new RegExp(
  "(?<![\\w./-])(" + Object.keys(TOOL_HUMAN_LABELS).sort((a, b) => b.length - a.length).join("|") + ")(?![\\w./-])",
  "g",
);

function humanizeSegment(segment) {
  return segment.replace(TOOL_NAME_RE, (name) => TOOL_HUMAN_LABELS[name]);
}

// Replace bare tool names in user-facing prose. Fenced code blocks,
// quoted text (user原文引用), blockquote lines and file paths are
// preserved verbatim; an inline-code span that is exactly one tool
// name is prose exposure and becomes the human label, while real
// inline code (commands, paths) is left alone.
export function humanizeToolNamesInText(text) {
  const source = String(text ?? "");
  if (!source) return source;
  return source.split(/(```[\s\S]*?(?:```|$))/g).map((chunk) => {
    if (chunk.startsWith("```")) return chunk;
    return chunk.split("\n").map((line) => {
      if (/^\s*>/.test(line)) return line;
      return line.split(/(`[^`\n]*`|「[^」\n]*」|“[^”\n]*”|"[^"\n]*")/g).map((part) => {
        if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
          const inner = part.slice(1, -1).trim();
          return TOOL_HUMAN_LABELS[inner] ? TOOL_HUMAN_LABELS[inner] : part;
        }
        if (/^(?:「|“|")/.test(part)) return part;
        return humanizeSegment(part);
      }).join("");
    }).join("\n");
  }).join("");
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
export const isFullSha = (value) => FULL_SHA_RE.test(String(value || "").trim());

// The one deterministic final report for a landed write, in plain
// words a non-engineer can act on: what was done, where the file is,
// whether it was checked, and the commit number. Engineering detail
// (commands, hashes of the approval batch, raw output) lives in the
// folded summary, never in this body. A missing fact is stated as
// missing instead of being silently dropped.
export function buildWriteReport({ branch = "", files = [], commitSha = "", readback = null } = {}) {
  const paths = [...new Set((Array.isArray(files) ? files : []).map((p) => String(p || "").trim()).filter(Boolean))];
  const sha = String(commitSha || "").trim();
  const verified = readback === true || readback?.verified === true;
  const fileText = paths.length === 1 ? "`" + paths[0] + "`"
    : paths.length ? paths.map((p) => "`" + p + "`").join("、") : "这次没有留下文件改动记录";
  return [
    paths.length ? "已经写好了。" : "已经处理好了。",
    "",
    "- 文件：" + fileText,
    "- 位置：" + (branch ? "任务分支 `" + branch + "`，还没有合进主分支" : "还没拿到保存位置，所以不能确认它存在哪里"),
    "- 检查：" + (verified
      ? "我重新打开确认过，文件在，内容也对得上。"
      : "没能确认。我重新打开时没对上，所以先别把这次当成已经完成。"),
    "- 提交编号：" + (isFullSha(sha) ? "`" + sha + "`" : "还没拿到，所以不能确认这次提交已经保存下来。"),
  ].join("\n");
}

// Failure body, always the same three answers: what did not happen,
// whether the repository was changed, and what to do next. Error
// codes stay in the folded detail / logs, never in this body.
export function buildFailureReport({ what = "这一步没做成。", repoChanged = null, next = "点重试，我会从这一步接着来；也可以把要求换个说法再发一次。" } = {}) {
  const changed = repoChanged === true
    ? "仓库已经被改动过一部分，我没有自动撤销；上面的记录里能看到改了什么。"
    : repoChanged === false
      ? "仓库没有被改动。"
      : "我没能确认仓库有没有被改动，所以先别假设它还是原样。";
  return [String(what).trim(), "", "- 仓库有没有被改动：" + changed, "- 下一步怎么办：" + String(next).trim()].join("\n");
}

// Extract write evidence from a persisted tool result (approval
// decision payload). Returns null when the result is not a landed
// write, so read-only rounds never grow a write report.
export function writeEvidenceFromToolResult(result) {
  if (!result || typeof result !== "object" || result.ok !== true) return null;
  if (result.decision && result.decision !== "approved") return null;
  const branch = String(result.branch || "").trim();
  const commitSha = String(result.after_sha || result.commit_sha || result.head_sha || result.sha || "").trim();
  const files = result.changed_paths || result.changedPaths || result.files
    || (result.path ? [result.path] : []);
  const hasFiles = Array.isArray(files) && files.length > 0;
  // Non-file approved writes (close/merge PR, delete branch): the
  // server already composed the deterministic body in `message`.
  if (!hasFiles && result.decision === "approved" && result.verified === true && typeof result.message === "string" && result.message) {
    return { branch, files: [], commitSha, message: result.message, readback: { verified: true, summary: result.verification || "" } };
  }
  if (!branch || (!hasFiles && !isFullSha(commitSha))) return null;
  return {
    branch,
    files: hasFiles ? files : [],
    commitSha,
    readback: {
      verified: result.verified === true || result.readback?.verified === true,
      summary: result.verification || result.readback?.summary || "",
    },
  };
}

// Final-body gate for a turn that landed a write: the body is the
// deterministic report and nothing else. Model prose is dropped, not
// merged, so a pending-approval sentence or an engineering term from
// the report round can never ride along in the same message.
export function finalizeAssistantReply(reply, messages = []) {
  const reports = [];
  const seen = new Set();
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== "tool") continue;
    let parsed = null;
    try { parsed = JSON.parse(String(message.content || "")); } catch { continue; }
    const evidence = writeEvidenceFromToolResult(parsed);
    if (!evidence) continue;
    const key = evidence.branch + "\0" + evidence.commitSha + "\0" + evidence.files.join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    reports.push(evidence.message || buildWriteReport(evidence));
  }
  if (reports.length) return reports.join("\n\n");
  return humanizeToolNamesInText(String(reply ?? ""));
}

// File paths + plain action for one approval, shared by the resolved
// summary line (live and replay read the same event fields) and the
// card copy. Create vs edit is only claimed when the card itself
// says so; otherwise the neutral 写入文件 is used.
export function approvalFileInfo(pendingAction = null) {
  const kp = pendingAction?.knownParams || {};
  const card = pendingAction?.approvalCard || {};
  const paths = [...new Set([
    ...(Array.isArray(kp.fileWrites) ? kp.fileWrites.map((w) => w?.path) : []),
    ...(Array.isArray(card.fileWrites) ? card.fileWrites.map((w) => w?.path) : []),
    ...(Array.isArray(kp.args?.patches) ? kp.args.patches.map((w) => w?.path) : []),
    kp.args?.path, kp.args?.to_path,
  ].map((p) => String(p || "").trim()).filter(Boolean))];
  const toolName = String(kp.toolName || card.toolName || "");
  const action = toolName === "create_file" ? "新建文件"
    : toolName === "delete_file" ? "删除文件"
    : toolName === "move_file" ? "移动文件"
    : ["update_file", "patch_file", "batch_patch"].includes(toolName) ? "修改文件"
    : paths.length ? "写入文件" : humanToolLabel(toolName || "workspace_exec");
  return { filePaths: paths, action };
}

export const rejectionReply = () => "好，我没做。\n\n- 仓库有没有被改动：没有。\n- 下一步怎么办：想继续时再发一次就行。";
