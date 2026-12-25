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

  if (card?.detail) {
    const detail = document.createElement("pre");
    detail.className = "approval-card-detail";
    detail.textContent = String(card.detail);
    el.append(detail);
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

    const handle = async (decision, activeBtn) => {
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      activeBtn.textContent = decision === "approve" ? t("approvalApproving") : t("approvalRejecting");
      try {
        await onDecision({ approvalCard: card, decision, cardEl: el, badgeEl: badge, actionsEl: actions });
      } catch {
        approveBtn.disabled = false;
        rejectBtn.disabled = false;
        approveBtn.textContent = card?.highImpact ? t("approvalApproveHigh") : t("approvalApprove");
        rejectBtn.textContent = t("approvalReject");
      }
    };
    approveBtn.addEventListener("click", () => handle("approve", approveBtn));
    rejectBtn.addEventListener("click", () => handle("reject", rejectBtn));
    actions.append(approveBtn, rejectBtn);
    el.append(actions);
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
