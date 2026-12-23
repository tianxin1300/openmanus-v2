export const TERMINAL_STATUSES = [
  "AWAITING_APPROVAL",
  "DELIVERED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
  "TIMED_OUT",
];

const STATUS_LABELS = {
  RECEIVED: "已接收",
  CONTEXT_BOUND: "已绑定上下文",
  PLANNED: "已规划",
  AUTHORIZED: "已授权",
  ASSIGNED: "已分配分支",
  EXECUTING: "执行中",
  RUNNING: "执行中",
  VERIFYING: "验证中",
  AWAITING_APPROVAL: "等待审批",
  DELIVERED: "已交付",
  FAILED: "已失败",
  BLOCKED: "已阻塞",
  CANCELLED: "已取消",
  TIMED_OUT: "已超时",
};

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(status);
}

export function renderIdleProgress(panel) {
  panel.hidden = false;
  panel.dataset.state = "idle";
  delete panel.dataset.taskId;
  delete panel.dataset.repo;
  panel.querySelector("#progress-step").textContent = "等待任务";
  panel.querySelector("#progress-badge").textContent = "就绪";
  panel.querySelector("#progress-count").textContent = "0 / 0";
  const taskIdEl = panel.querySelector("#progress-task-id");
  taskIdEl.hidden = true;
  taskIdEl.textContent = "";
  const prEl = panel.querySelector("#progress-pr");
  prEl.hidden = true;
  prEl.removeAttribute("href");
  panel.querySelector("#progress-fill").style.width = "0%";
  const track = panel.querySelector(".progress-track");
  if (track) track.setAttribute("aria-valuenow", "0");
  panel.querySelector("#progress-idle-hint").hidden = false;
  const errEl = panel.querySelector("#progress-error");
  errEl.hidden = true;
  errEl.textContent = "";
  const list = panel.querySelector("#progress-list");
  list.replaceChildren();
  list.hidden = true;
  const expand = panel.querySelector("#expand-progress");
  expand.hidden = true;
  expand.setAttribute("aria-expanded", "false");
  panel.querySelector("#cancel-task").hidden = true;
  panel.querySelector("#task-actions").hidden = true;
  panel.querySelector("#approve-cancel").hidden = true;
  const deployBtn = panel.querySelector("#deploy-task");
  if (deployBtn) deployBtn.hidden = true;
}

export function renderProgress(panel, task, expanded) {
  const steps = Array.isArray(task.steps) ? task.steps : [];
  const current =
    steps.find((s) => s.status === "in_progress") ||
    steps.find((s) => s.status === "failed");
  const done = steps.filter((s) => s.status === "completed").length;
  const pct = steps.length ? Math.round((done / steps.length) * 100) : 0;
  const status = task.status || "RECEIVED";
  const awaiting = status === "AWAITING_APPROVAL";
  const failed = ["FAILED", "BLOCKED", "TIMED_OUT"].includes(status);
  const cancelled = status === "CANCELLED";
  const merged = status === "DELIVERED" && Boolean(task.mergeSha || task.pr?.merged);
  const approved = Boolean(task.approvedAt) && !merged;
  const terminal = isTerminalStatus(status);

  panel.hidden = false;
  panel.dataset.state = merged
    ? "done"
    : approved
      ? "approved"
      : awaiting
        ? "awaiting"
        : failed
          ? "failed"
          : cancelled
            ? "cancelled"
            : terminal
              ? "done"
              : "active";
  panel.dataset.taskId = task.taskId || "";
  panel.dataset.repo = task.repo || "";

  panel.querySelector("#progress-step").textContent = merged
    ? (task.pr?.number ? "PR #" + task.pr.number + " 已合并" : "PR 已合并")
    : awaiting && !approved
      ? "PR 待审批"
      : current?.title || STATUS_LABELS[status] || status;
  panel.querySelector("#progress-badge").textContent = merged
    ? "已合并"
    : approved
      ? "已批准"
      : STATUS_LABELS[status] || status;
  panel.querySelector("#progress-count").textContent =
    done + " / " + steps.length + " · " + pct + "%";

  const taskIdEl = panel.querySelector("#progress-task-id");
  if (task.taskId) {
    taskIdEl.textContent = "ID " + task.taskId.slice(0, 8);
    taskIdEl.hidden = false;
  } else {
    taskIdEl.hidden = true;
  }

  const prUrl = task.pr?.url || task.prUrl || "";
  const prEl = panel.querySelector("#progress-pr");
  if (prUrl) {
    prEl.href = prUrl;
    prEl.textContent = task.pr?.number ? "PR #" + task.pr.number : "查看 PR";
    prEl.hidden = false;
  } else {
    prEl.hidden = true;
    prEl.removeAttribute("href");
  }

  panel.querySelector("#progress-fill").style.width = pct + "%";
  const track = panel.querySelector(".progress-track");
  if (track) track.setAttribute("aria-valuenow", String(pct));
  panel.querySelector("#progress-idle-hint").hidden = true;

  const errEl = panel.querySelector("#progress-error");
  if (task.error) {
    errEl.textContent = "失败原因：" + task.error;
    errEl.hidden = false;
  } else {
    errEl.textContent = "";
    errEl.hidden = true;
  }

  const list = panel.querySelector("#progress-list");
  list.replaceChildren();
  for (const step of steps) {
    const li = document.createElement("li");
    const isWaitingApprovalStep =
      awaiting && !approved && step.id === "server-approval" && step.status === "in_progress";
    const stepState =
      terminal && !awaiting && step.status === "in_progress"
        ? "stopped"
        : isWaitingApprovalStep
          ? "awaiting"
          : step.status || "pending";
    li.className = stepState;

    const icon = document.createElement("span");
    icon.className = "step-icon";
    icon.textContent =
      stepState === "completed"
        ? "✓"
        : stepState === "failed"
          ? "!"
          : stepState === "awaiting"
            ? "◆"
            : stepState === "in_progress"
              ? ""
              : stepState === "stopped"
                ? "×"
                : "·";

    const body = document.createElement("div");
    body.className = "step-body";
    const head = document.createElement("div");
    head.className = "step-head";
    const label = document.createElement("span");
    label.className = "step-title";
    label.textContent = step.title || step.id || "步骤";
    head.append(label);
    if (step.source) {
      const tag = document.createElement("span");
      tag.className = "step-source";
      tag.textContent = step.source === "model" ? "动态" : "服务端";
      head.append(tag);
    }
    body.append(head);
    if (step.error) {
      const error = document.createElement("pre");
      error.className = "step-error";
      error.textContent = step.error;
      body.append(error);
    }
    li.append(icon, body);
    list.append(li);
  }
  list.hidden = !expanded;

  const expand = panel.querySelector("#expand-progress");
  expand.hidden = steps.length === 0;
  expand.setAttribute("aria-expanded", String(Boolean(expanded)));
  expand.textContent = expanded ? "收起" : "展开";

  panel.querySelector("#cancel-task").hidden = terminal;
  const hasDiff = Array.isArray(task.diff) ? task.diff.length > 0 : Boolean(awaiting);
  const showDeploy = merged && Boolean(task.needsDeploy) && !task.deployRequestedAt;
  const showDiffBtn = awaiting || (failed && hasDiff) || (merged && hasDiff);
  const showActions = showDiffBtn || showDeploy;
  panel.querySelector("#task-actions").hidden = !showActions;
  panel.querySelector("#show-diff").hidden = !showDiffBtn;
  panel.querySelector("#approve-task").hidden = !awaiting || approved;
  const deployBtn = panel.querySelector("#deploy-task");
  if (deployBtn) deployBtn.hidden = !showDeploy;
  if (!awaiting || approved) {
    panel.querySelector("#approve-cancel").hidden = true;
  }
}
