const TERMINAL_STATUSES = [
  "AWAITING_APPROVAL",
  "DELIVERED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
  "TIMED_OUT",
  "PARTIALLY_DELIVERED",
];

const STATUS_LABELS = {
  RECEIVED: "已接收",
  CONTEXT_BOUND: "准备中",
  PLANNED: "已规划",
  AUTHORIZED: "已授权",
  ASSIGNED: "已分配",
  EXECUTING: "执行中",
  VERIFYING: "验证中",
  AWAITING_APPROVAL: "等待审批",
  DELIVERED: "已完成",
  FAILED: "已失败",
  BLOCKED: "已阻塞",
  CANCELLED: "已取消",
  TIMED_OUT: "已超时",
  PARTIALLY_DELIVERED: "部分完成",
};

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(status);
}

export function formatElapsedSeconds(task, nowMs = Date.now()) {
  const startMs = Date.parse(task?.createdAt || "");
  if (!Number.isFinite(startMs)) return 0;
  const terminal = isTerminalStatus(task?.status);
  const endMs = terminal && Number.isFinite(Date.parse(task?.updatedAt || ""))
    ? Date.parse(task.updatedAt)
    : nowMs;
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}

function setVisible(el, show) {
  if (el) el.hidden = !show;
}

export function renderIdleProgress(panel) {
  panel.hidden = true;
  panel.dataset.state = "idle";
  panel.dataset.expanded = "false";
  delete panel.dataset.taskId;
  delete panel.dataset.repo;

  const stepEl = panel.querySelector("#progress-step");
  if (stepEl) stepEl.textContent = "等待任务";
  const badgeEl = panel.querySelector("#progress-badge");
  if (badgeEl) {
    badgeEl.textContent = "就绪";
    badgeEl.hidden = true;
  }
  const countEl = panel.querySelector("#progress-count");
  if (countEl) countEl.textContent = "0 / 0 步";

  const details = panel.querySelector("#progress-details");
  setVisible(details, false);
  const taskIdEl = panel.querySelector("#progress-task-id");
  if (taskIdEl) {
    taskIdEl.hidden = true;
    taskIdEl.textContent = "";
  }
  const prEl = panel.querySelector("#progress-pr");
  if (prEl) {
    prEl.hidden = true;
    prEl.textContent = "";
    prEl.removeAttribute("href");
    if (prEl.dataset) delete prEl.dataset.status;
  }
  const fillEl = panel.querySelector("#progress-fill");
  if (fillEl) fillEl.style.width = "0%";
  const track = panel.querySelector(".progress-track");
  if (track) track.setAttribute("aria-valuenow", "0");

  setVisible(panel.querySelector("#progress-idle-hint"), false);
  const errEl = panel.querySelector("#progress-error");
  if (errEl) {
    errEl.hidden = true;
    errEl.textContent = "";
  }
  const list = panel.querySelector("#progress-list");
  if (list) {
    list.replaceChildren();
    list.hidden = true;
  }
  const expand = panel.querySelector("#expand-progress");
  if (expand) {
    expand.hidden = true;
    expand.setAttribute("aria-expanded", "false");
    expand.textContent = "⌄";
  }
  setVisible(panel.querySelector("#cancel-task"), false);
  setVisible(panel.querySelector("#task-actions"), false);
  setVisible(panel.querySelector("#approve-cancel"), false);
  setVisible(panel.querySelector("#deploy-task"), false);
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

  const stateName = merged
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

  panel.hidden = false;
  panel.dataset.state = stateName;
  panel.dataset.expanded = expanded ? "true" : "false";
  panel.dataset.taskId = task.taskId || "";
  panel.dataset.repo = task.repo || "";

  const elapsed = formatElapsedSeconds(task);
  const stepEl = panel.querySelector("#progress-step");
  if (stepEl) {
    stepEl.textContent = awaiting
      ? "等待审批"
      : merged
        ? "已合并"
        : failed
          ? (current?.title || STATUS_LABELS[status] || "失败")
          : (current?.title || STATUS_LABELS[status] || "执行中");
  }

  const badgeEl = panel.querySelector("#progress-badge");
  if (badgeEl) {
    badgeEl.hidden = false;
    badgeEl.textContent = merged
      ? "已合并"
      : approved
        ? "已批准"
        : awaiting
          ? "等待审批"
          : STATUS_LABELS[status] || status;
  }

  const countEl = panel.querySelector("#progress-count");
  if (countEl) {
    countEl.textContent = done + "/" + steps.length;
  }

  const details = panel.querySelector("#progress-details");
  setVisible(details, Boolean(expanded));

  const taskIdEl = panel.querySelector("#progress-task-id");
  if (taskIdEl) {
    const parts = [];
    if (task.taskId) parts.push("ID " + task.taskId.slice(0, 8));
    if (elapsed > 0) parts.push("已工作 " + elapsed + "s");
    if (parts.length) {
      taskIdEl.textContent = parts.join(" · ");
      taskIdEl.hidden = false;
    } else {
      taskIdEl.hidden = true;
    }
  }

  const prUrl = task.pr?.url || task.prUrl || "";
  const prEl = panel.querySelector("#progress-pr");
  if (prEl) {
    if (prUrl) {
      const prState = merged || task.pr?.merged ? "merged" : status === "CANCELLED" ? "closed" : "awaiting";
      prEl.href = prUrl;
      if (prEl.dataset) prEl.dataset.status = prState;
      prEl.className = "pr-link inline-link";
      prEl.textContent = task.pr?.number ? "PR #" + task.pr.number : "PR";
      prEl.hidden = false;
    } else {
      prEl.hidden = true;
      prEl.textContent = "";
      prEl.removeAttribute("href");
      if (prEl.dataset) delete prEl.dataset.status;
    }
  }

  const fillEl = panel.querySelector("#progress-fill");
  if (fillEl) fillEl.style.width = pct + "%";
  const track = panel.querySelector(".progress-track");
  if (track) track.setAttribute("aria-valuenow", String(pct));
  setVisible(panel.querySelector("#progress-idle-hint"), false);

  const errEl = panel.querySelector("#progress-error");
  if (errEl) {
    if (task.error) {
      errEl.textContent = "失败原因：" + task.error;
      errEl.hidden = false;
    } else {
      errEl.textContent = "";
      errEl.hidden = true;
    }
  }

  const list = panel.querySelector("#progress-list");
  if (list) {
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
  }

  const expand = panel.querySelector("#expand-progress");
  if (expand) {
    expand.hidden = steps.length === 0;
    expand.setAttribute("aria-expanded", String(Boolean(expanded)));
    expand.textContent = expanded ? "⌃" : "⌄";
  }

  setVisible(panel.querySelector("#cancel-task"), !terminal);
  const hasDiff = Array.isArray(task.diff) ? task.diff.length > 0 : Boolean(awaiting);
  const showDeploy = merged && Boolean(task.needsDeploy) && !task.deployRequestedAt;
  const showDiffBtn = awaiting || (failed && hasDiff) || (merged && hasDiff);
  const showActions = showDiffBtn || showDeploy || (awaiting && !approved);
  setVisible(panel.querySelector("#task-actions"), showActions);
  setVisible(panel.querySelector("#show-diff"), showDiffBtn);
  setVisible(panel.querySelector("#approve-task"), awaiting && !approved);
  setVisible(panel.querySelector("#deploy-task"), showDeploy);
  if (!awaiting || approved) {
    setVisible(panel.querySelector("#approve-cancel"), false);
  }
}
