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
  readback: "回读确认",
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

// The one deterministic final report for a landed write. All four
// elements are always present; a missing fact is stated as missing
// instead of being silently dropped (the 14:xx retest defect).
export function buildWriteReport({ branch = "", files = [], commitSha = "", readback = null, commands = [] } = {}) {
  const paths = [...new Set((Array.isArray(files) ? files : []).map((p) => String(p || "").trim()).filter(Boolean))];
  const sha = String(commitSha || "").trim();
  const verified = readback === true || readback?.verified === true;
  const readbackSummary = typeof readback?.summary === "string" ? humanizeToolNamesInText(readback.summary.trim()) : "";
  const parts = [
    "已提交到分支「" + (branch || "未取得分支名") + "」。",
    "文件：" + (paths.length ? paths.join("、") : "无文件改动记录") + "。",
    "提交 SHA：" + (isFullSha(sha) ? sha : "未取得完整 SHA，不能确认提交") + "。",
    "回读结果：" + (verified
      ? "通过" + (readbackSummary ? "（" + readbackSummary.replace(/^回读验证通过[：:]?\s*/, "").replace(/。$/, "") + "）" : "")
      : "未通过" + (readbackSummary ? "（" + readbackSummary.replace(/^回读验证(?:未通过|异常|失败)[：:]?\s*/, "").replace(/。$/, "") + "）" : "（没有回读证据，不能确认已落盘）")) + "。",
  ];
  const cmds = (Array.isArray(commands) ? commands : []).map((c) => String(c).trim()).filter(Boolean);
  if (cmds.length) parts.push("同批命令（" + cmds.join("、") + "）也已跑完，完整日志收在上面的折叠摘要里。");
  return parts.join("");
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
  if (!branch || (!hasFiles && !isFullSha(commitSha))) return null;
  if (!hasFiles && result.verified !== true) return null;
  return {
    branch,
    files: hasFiles ? files : [],
    commitSha,
    readback: {
      verified: result.verified === true || result.readback?.verified === true,
      summary: result.verification || result.readback?.summary || "",
    },
    commands: Array.isArray(result.commands) ? result.commands : [],
  };
}

function reportAlreadyComplete(reply, evidence) {
  return Boolean(evidence.branch && reply.includes(evidence.branch)
    && isFullSha(evidence.commitSha) && reply.includes(evidence.commitSha)
    && evidence.files.every((f) => reply.includes(f))
    && /回读/.test(reply));
}

// Final-body gate for model report rounds: humanize bare tool names,
// then append the server-assembled write report for every landed
// write in this turn that the model text does not already carry in
// full. The model may narrate around it; it cannot omit the facts.
export function finalizeAssistantReply(reply, messages = []) {
  let text = humanizeToolNamesInText(String(reply ?? ""));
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
    if (reportAlreadyComplete(text, evidence)) continue;
    text = (text.trim() ? text.trim() + "\n\n" : "") + buildWriteReport(evidence);
  }
  return text;
}
