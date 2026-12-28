import { t, humanErrorText } from "./i18n.mjs";
const TERMINAL_STATUSES = [
  "CHAT",
  "AWAITING_APPROVAL",
  "DELIVERED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
  "TIMED_OUT",
  "PARTIALLY_DELIVERED",
  "EXPIRED",
];

export const STATUS_LABELS = {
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
  PARTIALLY_DELIVERED: "部分交付",
  EXPIRED: "已过期",
  CHAT: "对话已完成",
};

export function localizeStatusLabel(status) {
  return STATUS_LABELS[status] || "处理中";
}

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(status);
}

export function formatStepDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  return ms >= 1000 ? (ms / 1000).toFixed(1) + "s" : Math.round(ms) + "ms";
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

export function renderProgress(panel, task, expanded, handlers = {}) {
  const steps = Array.isArray(task.steps) ? task.steps : [];
  const current =
    steps.find((s) => s.status === "in_progress") ||
    steps.find((s) => s.status === "failed");
  const done = steps.filter((s) => s.status === "completed").length;
  const completedChapters = Array.isArray(task.longDocState?.completedChapters) ? task.longDocState.completedChapters.length : 0;
  const totalChapters = Number(task.longDocState?.totalChapters) || 0;
  const pct = totalChapters > 0 ? Math.round((completedChapters / totalChapters) * 100) : (steps.length ? Math.round((done / steps.length) * 100) : 0);
  const status = task.status || "RECEIVED";
  const awaiting = status === "AWAITING_APPROVAL";
  const ciReady = task.ci?.status === "completed" && task.ci?.conclusion === "success" && Boolean(task.headSha) && task.ci?.headSha === task.headSha;
  const ciPending = task.ci?.status === "pending" || task.ci?.runStatus === "in_progress";
  const awaitingLabel = ciReady ? "等待审批" : ciPending ? "等待 CI 检查" : "CI 未通过或证据未匹配当前提交";
  const failed = ["FAILED", "BLOCKED", "TIMED_OUT"].includes(status);
  const cancelled = status === "CANCELLED";
  const partial = status === "PARTIALLY_DELIVERED" || task.auditState === "partial";
  const expired = status === "EXPIRED";
  const planningLongDoc = Boolean(task.longDoc?.enabled) && totalChapters === 0 && !awaiting && !isTerminalStatus(status);
  const merged = status === "DELIVERED" && !partial && task.pr?.state !== "open" && task.pr?.merged !== false && Boolean(task.mergeSha || task.pr?.merged);
  const deployPending = task.deployStatus === "pending";
  const deployFailed = task.deployStatus === "failed";
  const deployUnconfirmed = task.deployStatus === "unconfirmed";
  const deployComplete = task.deployStatus === "completed" || Boolean(task.deployedVersionId);
  const deploySourceLabel = task.deploySource === "task-deploy" ? "任务卡手动部署" : task.deploySource === "app-manual" ? "应用内手动部署" : "主线自动部署";
  const approved = Boolean(task.approvedAt) && !merged && !partial;
  const terminal = isTerminalStatus(status);

  const stateName = deployFailed || deployUnconfirmed ? "warning" : deployPending ? "active" : partial ? "warning"
    : merged ? "done" : approved ? "approved" : awaiting ? "awaiting" : expired ? "cancelled" : failed ? "failed" : cancelled ? "cancelled" : terminal ? "done" : "active";

  panel.hidden = false;
  panel.dataset.state = stateName;
  panel.dataset.expanded = expanded ? "true" : "false";
  panel.dataset.taskId = task.taskId || "";
  panel.dataset.repo = task.repo || "";

  const elapsed = formatElapsedSeconds(task);
  const stepEl = panel.querySelector("#progress-step");
  if (stepEl) {
    stepEl.textContent = deployPending ? "生产部署正在排队" : deployFailed ? "生产部署失败：" + (task.deployError || "请查看部署运行记录")
      : deployUnconfirmed ? "部署结果未确认：" + (task.deployError || "未能核验本次生产部署") + "（" + deploySourceLabel + "）"
      : deployComplete ? "部署流水线已完成" + (task.deployedVersionId ? "，生产版本 " + task.deployedVersionId : "，但未返回本次部署 Version ID") + "（" + deploySourceLabel + "）"
      : partial ? t("partialDelivered") : expired ? "已过期（保留 Diff/PR/审计）" : awaiting ? awaitingLabel : merged ? "已合并"
        : planningLongDoc ? "正在规划章节"
        : totalChapters > 0 && current?.source === "longdoc" ? current.title + "（" + (completedChapters + 1) + "/" + totalChapters + "章）"
          : failed ? (current?.title || STATUS_LABELS[status] || "失败") : (current?.title || STATUS_LABELS[status] || "执行中");
  }

  const badgeEl = panel.querySelector("#progress-badge");
  if (badgeEl) {
    badgeEl.hidden = false;
    badgeEl.textContent = deployPending ? "部署排队中" : deployFailed ? "部署失败" : deployUnconfirmed ? "部署结果未确认" : deployComplete ? (task.deployedVersionId ? "生产已部署" : "部署结果未核验")
      : partial ? t("partialDelivered") : merged ? "已合并" : approved ? "已批准" : awaiting ? awaitingLabel : STATUS_LABELS[status] || "处理中";
  }

  const countEl = panel.querySelector("#progress-count");
  if (countEl) {
    countEl.textContent = deployPending ? "等待生产流水线" : deployFailed ? "部署未完成" : deployUnconfirmed ? "本次 Version 未确认" : deployComplete
      ? (task.deployedVersionId ? "生产版本 " + task.deployedVersionId : "版本编号未确认") : planningLongDoc ? "正在规划章节" : totalChapters > 0 ? completedChapters + "/" + totalChapters + "章完成" : done + "/" + steps.length;
  }

  const details = panel.querySelector("#progress-details");
  setVisible(details, Boolean(expanded));

  const taskIdEl = panel.querySelector("#progress-task-id");
  if (taskIdEl) {
    const parts = [];
    if (task.taskId) parts.push("ID " + task.taskId.slice(0, 8));
    if (elapsed > 0) parts.push("已工作 " + elapsed + "s");
    const tm = task.timings;
    if (tm?.fastLane) parts.push("快车道");
    const segs = [["分支", tm?.branchMs], ["执行", tm?.executeMs], ["PR", tm?.prMs], ["CI", tm?.ciMs]]
      .filter(([, v]) => Number.isFinite(v) && v > 0)
      .map(([k, v]) => k + " " + formatStepDuration(v));
    if (segs.length) parts.push(segs.join(" · "));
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
      const prState = merged ? "merged" : (task.pr?.state === "closed" || status === "CANCELLED") ? "closed" : "awaiting";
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
    const warnMsg = task.error ? "失败原因：" + task.error : (task.streamWarning ? "实时日志提醒：" + task.streamWarning : "");
    errEl.textContent = warnMsg;
    errEl.hidden = !warnMsg;
  }

  const list = panel.querySelector("#progress-list");
  if (list) {
    list.replaceChildren();
    const visibleSteps = planningLongDoc ? [{ title: "正在规划章节", status: "in_progress", source: "longdoc" }] : steps;
    for (const step of visibleSteps) {
      const li = document.createElement("li");
      const isWaitingApprovalStep =
        awaiting && ciReady && !approved && step.id === "server-approval" && step.status === "in_progress";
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
      label.textContent = step.title || "执行步骤";
      head.append(label);
      if (step.source) {
        const tag = document.createElement("span");
        tag.className = "step-source";
        tag.textContent = step.source === "longdoc" ? "章节" : step.source === "model" ? "动态" : "服务端";
        head.append(tag);
      }
      if (Number.isFinite(step.durationMs) && step.durationMs > 0) {
        const dur = document.createElement("span");
        dur.className = "step-duration";
        dur.textContent = formatStepDuration(step.durationMs);
        head.append(dur);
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
  const existingGap = details?.querySelector?.(".audit-gap-box");
  if (existingGap) existingGap.remove();
  if (partial && details && typeof document !== "undefined") {
    const rec = task.auditRecovery || {}, gap = document.createElement("div"), head = document.createElement("strong"), meta = document.createElement("div"), btns = document.createElement("div");
    gap.className = "audit-gap-box"; meta.className = "audit-gap-meta"; btns.className = "audit-gap-actions"; head.textContent = t("auditPartial");
    const evNames = (Array.isArray(rec.pendingEvents) ? rec.pendingEvents : []).map((e) => e?.type).filter(Boolean);
    meta.textContent = [evNames.length ? t("auditMissingLabel", { items: evNames.join(", ") }) : "", rec.attempts ? t("auditAttemptsLabel", { count: rec.attempts }) : "", humanErrorText(rec.lastError || rec.error, "")].filter(Boolean).join(" · ");
    const checkBtn = document.createElement("button"); checkBtn.type = "button"; checkBtn.className = "secondary-button audit-gap-btn"; checkBtn.textContent = t("auditCheckBtn");
    checkBtn.addEventListener("click", async () => {
      if (!handlers.api?.evidence) return;
      checkBtn.disabled = true; checkBtn.textContent = t("auditChecking");
      try { const ev = await handlers.api.evidence(task.taskId, task.repo); const miss = ev?.completeness?.missing || ev?.auditRecovery?.pendingEvents?.map((x) => x.type) || []; meta.textContent = miss.length ? t("auditMissingLabel", { items: miss.join(", ") }) : t("auditComplete"); } catch (e) { meta.textContent = t("auditCheckFailed", { error: e.message }); } finally { checkBtn.disabled = false; checkBtn.textContent = t("auditCheckBtn"); }
    });
    const recBtn = document.createElement("button"); recBtn.type = "button"; recBtn.id = "audit-recover-btn"; recBtn.className = "primary-button audit-gap-btn"; recBtn.textContent = t("auditRecoverBtn");
    recBtn.addEventListener("click", () => handlers.onRecoverAudit?.(recBtn));
    btns.append(checkBtn, recBtn); gap.append(head, meta, btns); details.append(gap);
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
  const showDiffBtn = awaiting || (failed && hasDiff) || (merged && hasDiff) || (partial && hasDiff);
  const showActions = showDiffBtn || showDeploy || (awaiting && !approved && ciReady);
  setVisible(panel.querySelector("#task-actions"), showActions);
  setVisible(panel.querySelector("#show-diff"), showDiffBtn);
  const approve = panel.querySelector("#approve-task");
  setVisible(approve, awaiting && !approved && ciReady);
  if (approve) { approve.disabled = awaiting && !ciReady; approve.title = awaiting && !ciReady ? "CI 尚未全部通过，暂不能批准合并" : ""; }
  setVisible(panel.querySelector("#deploy-task"), showDeploy);
  if (!awaiting || approved) {
    setVisible(panel.querySelector("#approve-cancel"), false);
  }
}
