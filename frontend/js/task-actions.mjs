import { showDiff } from "./diff.mjs";
import { sortMessagesBySeq } from "./conversation-switch.mjs";
import { dedupeMessages } from "./messages.mjs";
import { t, humanErrorText } from "./i18n.mjs";

function prStatusMapForTask(task) {
  const num = task?.pr?.number;
  if (!num) return {};
  const merged = Boolean(task.mergeSha || task.pr?.merged);
  return { [num]: merged ? "merged" : task.status === "CANCELLED" ? "closed" : "awaiting" };
}

export function buildStopReportText(report) {
  if (!report || !Number.isFinite(Number(report.residualProcesses))) return "";
  const voided = Number(report.voidedApprovals) || 0;
  const residual = Number(report.residualProcesses);
  const runner = report.runnerRunId
    ? (report.runnerCancelled ? "Runner 已终止" : "Runner 未能确认终止")
    : "没有正在运行的 Runner";
  const residualText = residual === 0 ? "残留进程 0 个，无残留" : "残留进程 " + residual + " 个，未能全部停净";
  return "停止报告：已作废待批卡 " + voided + " 张；" + runner + "；" + residualText + "。";
}

export function buildStatusSummaryText(task) {
  const pr = task.pr?.url || task.prUrl || "";
  const prNum = task.pr?.number ? "PR #" + task.pr.number : "PR";
  if (task.status === "AWAITING_APPROVAL") {
    const ciReady = task.ci?.status === "completed" && task.ci?.conclusion === "success" && Boolean(task.headSha) && task.ci?.headSha === task.headSha;
    const ciPending = task.ci?.status === "pending" || task.ci?.runStatus === "in_progress";
    const ciText = ciReady ? "CI 已通过当前提交的全部必需检查。" : ciPending ? "CI 仍在检查当前提交，暂不能批准合并。" : "当前提交的 CI 未通过或缺少匹配的成功证据，暂不能批准合并。";
    return ciText + (pr ? "\nPR 待审批：" + pr : "");
  }
  if (task.status === "DELIVERED" && task.mergeSha) {
    const deployNotice = task.deployStatus === "unconfirmed"
      ? "\n部署结果未确认：" + (task.deployError || "未能从本次部署运行记录确认生产 Version 和流量。")
      : "";
    return prNum + " 已合并（`" + task.mergeSha.slice(0, 8) + "`）。" + deployNotice + (pr ? "\n" + pr : "");
  }
  if (task.status === "DELIVERED") {
    return pr ? "任务已完成，关联 " + prNum + "：\n" + pr : (task.summary || "任务已完成。");
  }
  if (task.status === "PARTIALLY_DELIVERED") {
    return t("partialDelivered") + "：" + (task.summary || humanErrorText(task.error, t("auditPartial"))) + (pr ? "\n" + pr : "");
  }
  if (task.status === "FAILED") return "任务失败：" + humanErrorText(task.error, "未知错误，这一步没有确认执行成功，点重试可从失败步续跑。");
  if (task.status === "BLOCKED") return "任务已阻塞：" + humanErrorText(task.error, "等待解除阻塞");
  if (task.status === "TIMED_OUT") return "任务已超时：" + humanErrorText(task.error, "超出执行时限");
  if (task.status === "CANCELLED") {
    const done = (task.steps || []).filter((step) => step.status === "completed").length;
    const active = (task.steps || []).find((step) => step.status === "in_progress");
    const files = [...new Set([...(task.diff || []).map((item) => item?.path), ...(task.longDocState?.writtenToBranch && task.longDocState.path ? [task.longDocState.path] : [])].filter(Boolean))];
    const startedAt = Date.parse(task.createdAt || ""), endedAt = Date.parse(task.updatedAt || "");
    const elapsed = Number.isFinite(startedAt) ? Math.max(1, Math.floor(((Number.isFinite(endedAt) ? endedAt : Date.now()) - startedAt) / 1000)) : null;
    const chapters = task.longDocState ? "已完成 " + (task.longDocState.completedChapters || []).length + " 章，累计约 " + (task.longDocState.chaptersEvidence || []).reduce((sum, item) => sum + (Number(item.actualChars) || 0), 0) + " 字。" : "";
    const fileState = files.length
      ? "文件改动保留在分支「" + (task.branch || "当前分支") + "」：" + files.join("、") + "；没有自动删除。"
      : "目前没有已落盘的文件改动。";
    const nextStep = task.longDocState ? "下一步可从第 " + ((task.longDocState.completedChapters || []).length + 1) + " 章继续，或先检查已保留的论文文件。" : "下一步可先查看分支改动，再决定是否重新发起任务。";
    const stopText = buildStopReportText(task.stopReport);
    return "任务已停止。已完成 " + done + " 项；" + (active?.title ? "停止时正在「" + active.title + "」。" : "停止时没有正在运行的步骤。") + chapters + fileState + (elapsed === null ? "" : "本次共耗时约 " + elapsed + " 秒。") + (stopText ? stopText : "") + nextStep;
  }
  return "";
}

function appendAssistantWithDiff({ task, text, addMessage, api, onDiffReady, expandDiffCard = false, isCurrent = () => true }) {
  const diff = Array.isArray(task.diff) ? task.diff : [];
  const baseMeta = {
    turnId: task.lastTurnId || undefined,
    modelUsed: task.modelUsed,
    retryText: task.instruction,
    at: task.updatedAt || task.createdAt,
    prStatuses: prStatusMapForTask(task),
  };
  if (diff.length) {
    onDiffReady?.({ branch: task.branch || "main", headSha: task.headSha || "", diff });
    addMessage("assistant", text, { ...baseMeta, diff, expandDiffCard });
    return;
  }
  const needsDiffFetch = ["AWAITING_APPROVAL", "DELIVERED", "PARTIALLY_DELIVERED", "FAILED"].includes(task.status);
  if (needsDiffFetch && api?.diff && task.taskId && task.repo) {
    api.diff(task.taskId, task.repo).then((res) => {
      if (!isCurrent()) return;
      const fetched = Array.isArray(res?.diff) ? res.diff : [];
      if (fetched.length) onDiffReady?.(res);
      addMessage("assistant", text, { ...baseMeta, ...(fetched.length ? { diff: fetched, expandDiffCard } : {}) });
    }).catch(() => {
      if (isCurrent()) addMessage("assistant", text, baseMeta);
    });
    return;
  }
  addMessage("assistant", text, baseMeta);
}

export function formatThreadTranscript(task) {
  if (!task || typeof task !== "object") return "";
  const lines = [];
  const title = task.customTitle || task.instruction || task.taskId || "";
  if (title) lines.push("# " + title);
  if (task.repo) lines.push("Repo: " + task.repo + (task.branch ? " (" + task.branch + ")" : ""));
  if (task.pr?.url || task.prUrl) lines.push("PR: " + (task.pr?.url || task.prUrl));
  const msgs = Array.isArray(task.messages)
    ? task.messages.filter((m) => m && typeof m.content === "string" && m.content.trim())
    : [];
  if (msgs.length) {
    if (lines.length) lines.push("");
    for (const m of msgs) {
      const label = m.role === "assistant" ? "Assistant" : "User";
      lines.push(label + ":\n" + m.content.trim());
    }
    const hasAssistant = msgs.some((m) => m.role === "assistant");
    if (!hasAssistant) {
      const summary = buildStatusSummaryText(task);
      if (summary) lines.push("Assistant:\n" + summary);
    }
  } else {
    if (lines.length) lines.push("");
    if (task.instruction) lines.push("User:\n" + task.instruction.trim());
    const summary = buildStatusSummaryText(task);
    if (summary) lines.push("Assistant:\n" + summary);
  }
  return lines.join("\n\n").trim();
}
let toastTimer = null;
export function showToast(msg) {
  const el = document.querySelector("#app-toast");
  if (!el || !msg) return;
  el.textContent = String(msg);
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
}
export function isChatThread(task) {
  return Boolean(task && (task.threadType === "chat" || task.status === "CHAT"));
}

export function syncThreadUrl(targetRepo, id) {
  const params = new URLSearchParams(location.search);
  params.delete("thread");
  if (targetRepo) params.set("repo", targetRepo);
  if (id) params.set("taskId", id);
  else params.delete("taskId");
  history.replaceState(null, "", params.toString() ? "?" + params : location.pathname);
}

export function restoreTaskThread({ task, notifiedStates, addMessage, api, onDiffReady, isCurrent = () => true }) {
  if (!task?.taskId) return;
  // Seed the notified marker for the status being restored instead of
  // clearing it: an SSE replay of this same status must not append the
  // terminal summary a second time. Reopening still re-renders from the
  // messages themselves, so seeding never hides the summary.
  const summaryText = buildStatusSummaryText(task);
  if (summaryText) notifiedStates?.add(task.taskId + ":" + task.status);
  const messages = dedupeMessages(sortMessagesBySeq(
    Array.isArray(task.messages)
      ? task.messages.filter((m) => m && typeof m.content === "string" && m.content.trim())
      : [],
  ));
  if (isChatThread(task)) {
    for (const msg of messages) {
      // Each message keeps its own at/turnId/modelUsed; old replies never
      // inherit the task-level modelUsed (and its rotation) .
      const meta = { at: msg.at, turnId: msg.turnId, restored: true };
      if (msg.role === "assistant" && msg.modelUsed) meta.modelUsed = msg.modelUsed;
      addMessage(msg.role === "assistant" ? "assistant" : "user", msg.content, meta);
    }
    return;
  }
  const diff = Array.isArray(task.diff) ? task.diff : [];
  const hasAssistantMsg = messages.some((m) => m.role === "assistant");
  const lastAssistantIdx = hasAssistantMsg
    ? messages.reduce((last, m, idx) => (m.role === "assistant" ? idx : last), -1)
    : -1;
  const prStatuses = prStatusMapForTask(task);
  if (messages.length) {
    messages.forEach((msg, idx) => {
      const isLastAssistant = idx === lastAssistantIdx;
      const meta = { at: msg.at, turnId: msg.turnId, restored: true };
      if (msg.role === "assistant" && msg.modelUsed) meta.modelUsed = msg.modelUsed;
      if (isLastAssistant && task.chatTurn?.state === "failed" && msg.turnId === task.chatTurn.turnId) {
        meta.failedTurn = { taskId: task.taskId, repo: task.repo, turnId: task.chatTurn.turnId };
      }
      if (isLastAssistant) {
        meta.retryText = task.instruction;
        meta.prStatuses = prStatuses;
        if (diff.length) { meta.diff = diff; meta.expandDiffCard = task.status === "AWAITING_APPROVAL"; }
      }
      addMessage(msg.role === "assistant" ? "assistant" : "user", msg.content, meta);
    });
  } else if (task.instruction) {
    addMessage("user", task.instruction, { at: task.createdAt, restored: true });
  }
  if (diff.length) {
    onDiffReady?.({ branch: task.branch || "main", headSha: task.headSha || "", diff });
  }
  if (!hasAssistantMsg) {
    if (summaryText) {
      appendAssistantWithDiff({
        task,
        text: summaryText,
        addMessage,
        api,
        onDiffReady,
        expandDiffCard: task.status === "AWAITING_APPROVAL",
        isCurrent,
      });
    } else if (diff.length) {
      const pr = task.pr?.url || task.prUrl || "";
      const paths = diff.map((item) => item?.path).filter(Boolean);
      const restoredText = pr
        ? "当前分支「" + (task.branch || "main") + "」的变更关联 PR：" + pr
        : paths.length
          ? "已重新读取分支「" + (task.branch || "main") + "」上的文件改动：" + paths.join("、") + "。"
          : "已重新读取任务记录，目前没有可展示的文件改动。";
      addMessage("assistant", restoredText, {
        retryText: task.instruction,
        at: task.updatedAt || task.createdAt,
        prStatuses,
        diff,
        expandDiffCard: false,
      });
    }
  }
}

export function notifyTaskTransition({ task, notifiedStates, addMessage, api, onDiffReady, isCurrent = () => true }) {
  if (!task?.taskId || !isCurrent()) return;
  const key = task.taskId + ":" + task.status;
  if (notifiedStates.has(key)) return;
  const text = buildStatusSummaryText(task);
  if (!text) return;
  notifiedStates.add(key);
  appendAssistantWithDiff({
    task,
    text,
    addMessage,
    api,
    onDiffReady,
    expandDiffCard: task.status === "AWAITING_APPROVAL",
    isCurrent,
  });
}

export async function runTaskCancel({ api, task, addMessage, paint, isCurrent = () => true }) {
  if (!task) return;
  const btn = document.querySelector("#cancel-task");
  btn.disabled = true;
  try {
    const result = await api.cancel(task.taskId, task.repo);
    if (!isCurrent()) return;
    const latest = await api.task(task.taskId, task.repo);
    if (!isCurrent()) return;
    if (!latest.stopReport && result && Number.isFinite(Number(result.residualProcesses))) {
      latest.stopReport = {
        voidedApprovals: result.voidedApprovals,
        runnerRunId: result.runnerRunId,
        runnerCancelled: result.runnerCancelled,
        residualProcesses: result.residualProcesses,
      };
    }
    let summary = buildStatusSummaryText(latest);
    if (!buildStopReportText(latest.stopReport)) {
      summary = (summary ? summary + "\n" : "") + "停止报告未返回，残留进程数未知，不能确认已全部停净。";
    }
    if (summary) addMessage("assistant", summary);
    paint(latest, { notify: false });
  } catch (error) {
    if (isCurrent()) addMessage("assistant", "取消失败：" + error.message);
  } finally {
    btn.disabled = false;
  }
}

export async function runShowDiff({ api, task, addMessage, fileViewer, isCurrent = () => true }) {
  if (!task) return addMessage("assistant", "当前没有可查看 Diff 的任务。");
  try {
    const data = await api.diff(task.taskId, task.repo);
    if (!isCurrent()) return;
    if (fileViewer) fileViewer.openReview(data);
    else showDiff(document.querySelector("#diff-dialog"), data);
  } catch (error) {
    if (isCurrent()) addMessage("assistant", "Diff 读取失败：" + error.message);
  }
}

export async function runTaskApprove({ api, task, approveBtn, approveCancelBtn, resetApproveArm, notifiedStates, addMessage, paint, onTaskUpdated, isCurrent = () => true }) {
  if (!task) return;
  approveBtn.disabled = true;
  approveCancelBtn.hidden = true;
  try {
    const result = await api.approve(task.taskId, task.repo);
    if (!isCurrent()) return;
    resetApproveArm();
    const prText = result.prNumber || task.pr?.number ? "PR #" + (result.prNumber || task.pr?.number) : "PR";
    const lines = [
      prText + " 已合并，合并 SHA：`" + (result.mergeSha || "") + "`",
      result.needsDeploy
        ? "此次合并涉及 V2 代码，如需上线请点击「申请部署」。"
        : "此次仅为文档变更，无需部署。",
    ];
    notifiedStates.add(task.taskId + ":" + result.status);
    addMessage("assistant", lines.join("\n"), { modelUsed: task.modelUsed });
    const latest = await api.task(task.taskId, task.repo);
    if (!isCurrent()) return;
    paint(latest);
    onTaskUpdated?.(latest, { reason: "approve", resubscribe: false });
  } catch (error) {
    if (!isCurrent()) return;
    resetApproveArm();
    const isPartial = error?.status === 503 && (error?.code === "audit_partial" || error?.data?.status === "PARTIALLY_DELIVERED");
    const latest = await api.task(task.taskId, task.repo).catch(() => task);
    if (!isCurrent()) return;
    if (isPartial) {
      const merged = error.data?.mergeSha || latest.mergeSha;
      const partialTask = { ...latest, status: "PARTIALLY_DELIVERED", auditState: "partial", auditRecovery: error.data?.auditRecovery || latest.auditRecovery, ...(merged ? { mergeSha: merged } : {}), error: "" };
      paint(partialTask);
      onTaskUpdated?.(partialTask, { reason: "approve", resubscribe: false });
      addMessage("assistant", t("partialMergeNotice", { message: error.data?.message || error.message }), { modelUsed: task.modelUsed });
    } else if (error?.code === "ci_not_green") {
      paint({ ...latest, error: "" });
      addMessage("assistant", "CI 门禁阻止了批准：当前提交的必需检查尚未全部通过，任务仍停留在等待审批。 " + error.message);
    } else {
      paint({ ...latest, error: "PR 合并失败：" + error.message });
      addMessage("assistant", "PR 合并失败，任务仍停留在等待审批：" + error.message);
    }
  } finally {
    approveBtn.disabled = false;
  }
}

export async function runTaskDeploy({ api, task, deployBtn, addMessage, paint, onTaskUpdated, isCurrent = () => true }) {
  if (!task || !deployBtn) return;
  deployBtn.disabled = true;
  const prev = deployBtn.textContent;
  deployBtn.textContent = "部署中…";
  try {
    const result = await api.deploy(task.taskId, task.repo);
    if (!isCurrent()) return;
    addMessage("assistant", result.message || (result.versionId ? "已部署：" + result.versionId : "已触发部署。"));
    const latest = await api.task(task.taskId, task.repo);
    if (!isCurrent()) return;
    paint(latest);
    onTaskUpdated?.(latest, { reason: "deploy", resubscribe: true });
  } catch (error) {
    const isPartial = error?.status === 503 && (error?.code === "audit_partial" || error?.data?.status === "PARTIALLY_DELIVERED");
    if (isPartial) {
      const latest = await api.task(task.taskId, task.repo).catch(() => task);
      if (!isCurrent()) return;
      const partialTask = { ...latest, status: "PARTIALLY_DELIVERED", auditState: "partial", auditRecovery: error.data?.auditRecovery || latest.auditRecovery, error: "" };
      paint(partialTask);
      onTaskUpdated?.(partialTask, { reason: "deploy", resubscribe: true });
      addMessage("assistant", t("partialDeployNotice", { message: error.data?.message || error.message }));
    } else if (isCurrent()) {
      addMessage("assistant", "部署失败：" + error.message);
    }
  } finally {
    deployBtn.disabled = false;
    deployBtn.textContent = prev;
  }
}

export async function runAuditRecover({ api, task, addMessage, paint, btn, isCurrent = () => true }) {
  if (!task?.taskId || !task?.repo) return;
  if (btn) { btn.disabled = true; btn.textContent = t("auditRecovering"); }
  try {
    const res = await api.recoverAudit(task.taskId, task.repo);
    if (!isCurrent()) return;
    addMessage?.("assistant", t("auditRecovered"));
    const latest = await api.task(task.taskId, task.repo).catch(() => ({ ...task, status: res.status || "DELIVERED", auditState: res.auditState || "complete" }));
    if (isCurrent()) paint?.(latest);
  } catch (error) {
    if (!isCurrent()) return;
    addMessage?.("assistant", t("auditRecoverFailed", { error: error.message }));
    const latest = await api.task(task.taskId, task.repo).catch(() => task);
    if (isCurrent()) paint?.(latest);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t("auditRecoverBtn"); }
  }
}

export function renderConversationLoadError(error, { targetRepo, clearStoredConversationId, reset, showHomeView, refreshHome, showToast, addMessage, conversation, retry, appendNode }) {
  if (error?.status === 404) { clearStoredConversationId(targetRepo); reset(); showHomeView(); refreshHome(); showToast("这条对话已不存在，已返回对话列表。"); return; }
  if (!appendNode) conversation.replaceChildren();
  addMessage("assistant", "暂时无法读取这条对话，已保留对话 ID。服务恢复后可重试。");
  const button = document.createElement("button");
  button.type = "button"; button.className = "secondary-btn"; button.textContent = "重试读取";
  button.addEventListener("click", retry);
  if (appendNode) appendNode(button); else conversation.append(button);
}

// Segment 2 failed-turn retry: POST the retry entry, wait for the
// same turnId's chat.turn.finished, render the final reply (or the
// next approval card) — never resend the prompt as a new turn.
export function createChatTurnRetryHandler({ api, addMessage, renderApprovalCard, isCurrent = () => true, onTask } = {}) {
  return async (failedTurn) => {
    if (!failedTurn?.taskId || !failedTurn?.repo) return;
    try {
      const result = await api.retryChatTurn(failedTurn.taskId, failedTurn.repo, { turnId: failedTurn.turnId || null });
      if (!isCurrent()) return;
      if (result?.task) onTask?.(result.task);
      if (result?.reply) {
        addMessage("assistant", result.reply, {
          modelUsed: result.modelUsed, turnId: result.turnId || failedTurn.turnId || undefined,
          ...(result.state === "failed" ? { failedTurn } : {}),
        });
      }
      if (result?.approvalCard?.status === "pending") renderApprovalCard?.(result.approvalCard, failedTurn.repo, failedTurn.taskId);
    } catch (error) {
      if (isCurrent()) addMessage("assistant", error.message, { failedTurn, turnId: failedTurn.turnId || undefined });
    }
  };
}
