import { t } from "./i18n.mjs";

export function createApprovalCardElement({ card, onDecision }) {
  const el = document.createElement("div");
  el.className = "approval-card";
  const status = String(card?.status || "pending");
  el.dataset.status = status;
  if (card?.highImpact || card?.riskLevel === "high") el.dataset.risk = "high";
  if (card?.cardId) el.dataset.cardId = String(card.cardId);

  const head = document.createElement("div");
  head.className = "approval-card-head";
  const title = document.createElement("span");
  title.className = "approval-card-title";
  title.textContent = card?.title || t("approvalTitle");
  const badge = document.createElement("span");
  badge.className = "approval-card-badge";
  badge.textContent = status === "approved"
    ? t("approvalStatusApproved")
    : status === "rejected"
      ? t("approvalStatusRejected")
      : (card?.highImpact ? t("approvalBadgeHigh") : t("approvalBadgeWrite"));
  head.append(title, badge);
  el.append(head);

  if (card?.summary) {
    const summary = document.createElement("div");
    summary.className = "approval-card-summary";
    summary.textContent = String(card.summary);
    el.append(summary);
  }

  const metaParts = [];
  if (card?.repo) metaParts.push(String(card.repo));
  if (card?.branch) metaParts.push(String(card.branch));
  if (card?.toolName) metaParts.push(String(card.toolName));
  if (metaParts.length) {
    const meta = document.createElement("div");
    meta.className = "approval-card-meta";
    meta.textContent = metaParts.join(" · ");
    el.append(meta);
  }

  // Structured file writes first: path, bytes, SHA-256, preview.
  for (const w of Array.isArray(card?.fileWrites) ? card.fileWrites : []) {
    const box = document.createElement("div");
    box.className = "approval-card-file";
    const head = document.createElement("div");
    head.className = "approval-card-file-head";
    head.textContent = "写入文件 " + w.path + "（" + w.bytes + " 字节" + (w.sha256 ? "，SHA-256 " + w.sha256 : "") + "）";
    box.append(head);
    if (w.preview) {
      const preview = document.createElement("pre");
      preview.className = "approval-card-detail";
      preview.textContent = "内容预览：\n" + w.preview + (w.previewTruncated ? "\n…（预览截断，省略 " + w.omittedChars + " 个字符）" : "");
      box.append(preview);
    }
    el.append(box);
  }
  if (Array.isArray(card?.commands) && card.commands.length) {
    const cmds = document.createElement("pre");
    cmds.className = "approval-card-detail";
    cmds.textContent = card.commands.map((c, i) => (i + 1) + ". " + c).join("\n");
    el.append(cmds);
  } else if (card?.detail && !(card.fileWrites || []).length) {
    const detail = document.createElement("pre");
    detail.className = "approval-card-detail";
    detail.textContent = String(card.detail);
    el.append(detail);
  }
  if (card?.rawDetail) {
    const fold = document.createElement("details");
    fold.className = "approval-card-raw";
    const label = document.createElement("summary");
    label.textContent = "原始参数";
    const raw = document.createElement("pre");
    raw.className = "approval-card-detail";
    raw.textContent = String(card.rawDetail);
    fold.append(label, raw);
    el.append(fold);
  }

  if (status === "pending" && typeof onDecision === "function") {
    const actions = document.createElement("div");
    actions.className = "approval-card-actions";
    const approveBtn = document.createElement("button");
    approveBtn.type = "button";
    approveBtn.className = "approval-card-btn approve";
    approveBtn.textContent = card?.highImpact ? t("approvalApproveHigh") : t("approvalApprove");
    const rejectBtn = document.createElement("button");
    rejectBtn.type = "button";
    rejectBtn.className = "approval-card-btn reject";
    rejectBtn.textContent = t("approvalReject");

    // Persistent in-card error row: a failed decision must never look
    // like "nothing happened" (the 23:41 silent-click bug). The api
    // layer already humanizes err.message; raw detail stays in logs.
    const errorEl = document.createElement("div");
    errorEl.className = "approval-card-error";
    errorEl.setAttribute?.("role", "alert");
    errorEl.hidden = true;
    const handle = async (decision, activeBtn) => {
      if (approveBtn.disabled || rejectBtn.disabled) return;
      errorEl.hidden = true;
      errorEl.textContent = "";
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      activeBtn.textContent = decision === "approve" ? t("approvalApproving") : t("approvalRejecting");
      try {
        await onDecision({ approvalCard: card, decision, cardEl: el, badgeEl: badge, actionsEl: actions });
      } catch (err) {
        approveBtn.disabled = false;
        rejectBtn.disabled = false;
        approveBtn.textContent = card?.highImpact ? t("approvalApproveHigh") : t("approvalApprove");
        rejectBtn.textContent = t("approvalReject");
        errorEl.textContent = String(err?.message || "这次没处理成功，请再点一次。");
        errorEl.hidden = false;
      }
    };
    approveBtn.addEventListener("click", () => handle("approve", approveBtn));
    rejectBtn.addEventListener("click", () => handle("reject", rejectBtn));
    actions.append(approveBtn, rejectBtn);
    el.append(actions, errorEl);
  }

  return el;
}

export function resolveApprovalCardElement(cardEl, badgeEl, actionsEl, status) {
  if (!cardEl) return;
  cardEl.dataset.status = status;
  if (badgeEl) {
    badgeEl.textContent = status === "approved" ? t("approvalStatusApproved") : t("approvalStatusRejected");
  }
  actionsEl?.remove();
}

// Full click chain for one card: feedback first (summary ticks, stream
// pre-opened by resumeApproval), POST, then resolve/settle. Errors are
// rethrown to the card's error row — never swallowed (23:41 bug).
export function createApprovalDecisionHandler({ card, taskId, targetRepo, api, workSummary, isCurrent, getTurnId, onResolved }) {
  return async ({ approvalCard, decision, cardEl, badgeEl, actionsEl }) => {
    if (!taskId || !targetRepo || !approvalCard.actionId) throw new Error("这张审批卡缺少任务信息，没法提交；请刷新对话后重试。");
    const turnId = getTurnId?.() || "";
    if (decision === "approve") workSummary.resumeApproval(taskId, { repo: targetRepo, turnId, toolCallIds: approvalCard.toolCallIds || [], commands: approvalCard.commands || [] });
    let res;
    try { res = await api.approvalDecision(taskId, targetRepo, { actionId: approvalCard.actionId, decision }); }
    catch (err) {
      const data = err?.data || {};
      if (data.pendingActionCleared) {
        resolveApprovalCardElement(cardEl, badgeEl, actionsEl, decision === "approve" ? "approved" : "rejected");
        if (isCurrent() && data.reply) onResolved?.({ reply: data.reply, task: data.task, turnId: data.turnId || data.task?.lastTurnId || turnId, decision });
        return;
      }
      if (decision === "approve") workSummary.settleApproval(taskId, { turnId });
      throw err;
    }
    if (res.ok === false && res.pendingAction) {
      if (decision === "approve") workSummary.settleApproval(taskId, { turnId });
      throw new Error(res.reply || "这次没执行成功，可以再点一次批准重试。");
    }
    resolveApprovalCardElement(cardEl, badgeEl, actionsEl, res.decision === "approve" ? "approved" : "rejected");
    if (!isCurrent()) return;
    if (res.task) workSummary.track(res.task, { resubscribe: true });
    onResolved?.({ ...res, turnId: res.turnId || res.task?.lastTurnId || turnId, decision });
  };
}
