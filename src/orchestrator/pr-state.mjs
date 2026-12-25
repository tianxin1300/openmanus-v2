export function collectApprovedFiles(changedPaths = [], diff = []) {
  const seen = new Set();
  const add = (p) => {
    const clean = String(p || "").trim().replace(/^`|`$/g, "");
    if (clean) seen.add(clean);
  };
  for (const p of Array.isArray(changedPaths) ? changedPaths : []) add(p);
  for (const entry of Array.isArray(diff) ? diff : []) add(entry?.path);
  return [...seen].sort();
}

export function buildPullRequestBody({ task = {}, ciLine = "pending", artifacts = "", changedPaths = [] } = {}) {
  const files = collectApprovedFiles(changedPaths, task.diff);
  if (!files.length) {
    throw new Error("pr_approved_files_empty");
  }
  const approvedBlock = [
    "<!-- APPROVED_FILES_START -->",
    ...files.map((file) => "- " + file),
    "<!-- APPROVED_FILES_END -->",
  ].join("\n");
  return [
    "Task: " + (task.taskId || ""),
    "",
    "Summary: " + (task.summary || "Repository changes prepared."),
    "",
    "Head SHA: " + (task.headSha || ""),
    "",
    approvedBlock,
    "",
    "CI: " + (ciLine || "pending"),
    "",
    "Screenshots:",
    artifacts || "Screenshot artifact missing.",
    "",
    "Status: awaiting_approval. Not merged. Not deployed.",
    "",
    "## 单用户假设（公开前需改造）",
    "- 当前按单用户/单工作区执行信封生成 PR；公开多用户后需继续按任务所属用户校验仓库授权与审批权限。",
  ].join("\n");
}

function ciIsGreen(task) {
  const ci = task?.ci || {};
  return ci.status === "completed" && ci.conclusion === "success" && (!task?.headSha || ci.headSha === task.headSha);
}

export function deriveAuthoritativePrState(task = {}, livePr = null) {
  const pr = task?.pr || null;
  const prNumber = Number(livePr?.number || pr?.number || 0) || null;
  const prUrl = livePr?.html_url || livePr?.url || pr?.url || null;
  if (!prNumber) {
    return {
      number: null,
      url: null,
      state: "none",
      merged: false,
      mergeSha: null,
      badgeLabel: "未创建",
      statusLabel: "未创建",
    };
  }
  let state;
  let merged = false;
  let mergeSha = null;
  if (livePr && typeof livePr === "object") {
    merged = Boolean(livePr.merged || livePr.merged_at);
    if (merged) {
      state = "merged";
      mergeSha = livePr.merge_commit_sha || livePr.mergeSha || task?.mergeSha || null;
    } else if (String(livePr.state || "").toLowerCase() === "closed") {
      state = "closed";
      mergeSha = null;
    } else {
      state = "open";
      mergeSha = null;
    }
  } else {
    const taskStatus = task?.status || "";
    const explicitOpen = pr?.state === "open" || pr?.merged === false || taskStatus === "AWAITING_APPROVAL" || taskStatus === "EXPIRED";
    const ciPendingOrFailed = Boolean(task?.ci) && !ciIsGreen(task) && !task?.approvedAt && taskStatus !== "DELIVERED";
    if (explicitOpen || ciPendingOrFailed) {
      state = taskStatus === "CANCELLED" ? "closed" : "open";
      merged = false;
      mergeSha = null;
    } else if ((taskStatus === "DELIVERED" || taskStatus === "PARTIALLY_DELIVERED") && Boolean(pr?.merged || task?.mergeSha)) {
      state = "merged";
      merged = true;
      mergeSha = task?.mergeSha || pr?.mergeSha || null;
    } else if (taskStatus === "CANCELLED") {
      state = "closed";
      merged = false;
      mergeSha = null;
    } else {
      state = "open";
      merged = false;
      mergeSha = null;
    }
  }
  const badgeLabel = state === "merged" ? "已合并" : state === "closed" ? "已关闭" : "等待审批";
  return {
    number: prNumber,
    url: prUrl,
    state,
    merged,
    mergeSha,
    badgeLabel,
    statusLabel: "PR #" + prNumber + " · " + badgeLabel,
  };
}

export function sanitizeTaskPrTruth(task, livePr = null) {
  if (!task || typeof task !== "object") return task;
  if (!task.pr?.number && !livePr?.number) return task;
  const auth = deriveAuthoritativePrState(task, livePr);
  const next = {
    ...task,
    pr: {
      ...(task.pr || {}),
      number: auth.number,
      url: auth.url,
      state: auth.state,
      merged: auth.merged,
      mergeSha: auth.mergeSha,
      statusLabel: auth.statusLabel,
    },
  };
  if (!auth.merged) {
    next.mergeSha = null;
    if (next.branchState === "merged_main") next.branchState = "unmerged_branch";
  } else if (auth.mergeSha) {
    next.mergeSha = auth.mergeSha;
  }
  return next;
}
