import { t } from "./i18n.mjs";

export function createApprovalCardElement({ card, onDecision }) {
  if (card?.status && card.status !== "pending") return createResolvedApprovalLine({ card });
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
  if (metaParts.length) {
    const meta = document.createElement("div");
    meta.className = "approval-card-meta";
    meta.textContent = metaParts.join(" · ");
    el.append(meta);
  }

  // Card body stays human: summary + file paths. Commands, branch,
  // bytes, content fingerprint and previews live in the folded detail.
  const detailLines = [];
  if (card?.branch) detailLines.push("保存位置：任务分支 `" + card.branch + "`，还没有合进主分支。");
  for (const w of Array.isArray(card?.fileWrites) ? card.fileWrites : []) {
    const box = document.createElement("div");
    box.className = "approval-card-file";
    const head = document.createElement("div");
    head.className = "approval-card-file-head";
    head.textContent = "文件 " + w.path;
    box.append(head);
    el.append(box);
    detailLines.push("文件 " + w.path + "（" + w.bytes + " 字节" + (w.sha256 ? "，内容指纹 SHA-256 " + w.sha256 : "") + "）");
    if (w.preview) detailLines.push("内容预览：\n" + w.preview + (w.previewTruncated ? "\n…（预览截断，省略 " + w.omittedChars + " 个字符）" : ""));
  }
  if (Array.isArray(card?.commands) && card.commands.length) detailLines.push(card.commands.map((c, i) => (i + 1) + ". " + c).join("\n"));
  else if (card?.detail) detailLines.push(String(card.detail));
  if (card?.rawDetail) detailLines.push(String(card.rawDetail));
  if (detailLines.length) {
    const fold = document.createElement("details");
    fold.className = "approval-card-raw";
    const label = document.createElement("summary");
    label.textContent = "看看具体内容";
    const detail = document.createElement("pre");
    detail.className = "approval-card-detail";
    detail.textContent = detailLines.join("\n\n");
    fold.append(label, detail);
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

const TOOL_HUMAN = { workspace_exec: "执行命令", create_file: "创建文件", update_file: "修改文件", patch_file: "修改文件", batch_patch: "批量修改文件", delete_file: "删除文件", move_file: "移动文件", create_branch: "创建分支", delete_branch: "删除分支", merge_pr: "合并 PR", close_pr: "关闭 PR" };
export const humanToolName = (name) => TOOL_HUMAN[name] || "写操作";
export function resolvedApprovalText({ decision, status, commands = [], tool, toolName, branch, filePaths, fileWrites, action } = {}) {
  const value = decision || status || "";
  const label = value === "approved" || value === "approve" ? "已批准" : value === "void" ? "已作废" : "已拒绝";
  const paths = (Array.isArray(filePaths) && filePaths.length ? filePaths : (Array.isArray(fileWrites) ? fileWrites.map((w) => w?.path) : []))
    .map(String).filter(Boolean);
  const what = paths.length ? (action || "写入文件") + " " + paths.join("、") : humanToolName(toolName || tool);
  return label + " · " + what;
}
export function createResolvedApprovalLine({ card = null, decision, commands, tool, branch, actionId, turnId, filePaths, action } = {}) {
  const el = document.createElement("div");
  el.className = "approval-card-resolved-line";
  const value = decision || card?.status || "rejected";
  el.dataset.status = value === "approve" ? "approved" : value;
  const id = actionId || card?.actionId;
  if (id) el.dataset.actionId = String(id);
  if (turnId) el.dataset.turnId = String(turnId);
  el.textContent = resolvedApprovalText({
    decision: value, commands: commands || card?.commands || [], filePaths, action,
    fileWrites: card?.fileWrites || [], tool, toolName: card?.toolName, branch: branch || card?.branch,
  });
  return el;
}
// Terminal cards collapse in place to one summary line, keeping their
// timeline position; the result message is appended after it.
export function resolveApprovalCardElement(cardEl, badgeEl, actionsEl, status, card = null) {
  if (!cardEl) return null;
  const line = createResolvedApprovalLine({ card, decision: status, actionId: cardEl.dataset?.actionId });
  if (typeof cardEl.replaceWith === "function") cardEl.replaceWith(line);
  else if (cardEl.parentElement?.replaceChild) cardEl.parentElement.replaceChild(line, cardEl);
  else { cardEl.dataset.status = status; actionsEl?.remove(); return cardEl; }
  return line;
}
// Rebuild resolved lines from the persisted event log (refresh path):
// one line per actionId (last decision wins), seq order preserved.
export function resolvedApprovalLinesFromEvents(events = []) {
  const byKey = new Map();
  for (const event of [...(Array.isArray(events) ? events : [])].sort((a, b) => (a.seq || 0) - (b.seq || 0))) {
    if (event?.type !== "tool.approval.resolved") continue;
    const data = event.data || {};
    const key = String(data.actionId || data.toolCallId || event.seq);
    byKey.set(key, {
      actionId: data.actionId || null, toolCallId: data.toolCallId || null,
      decision: data.decision || "rejected", branch: data.branch || null, filePaths: data.filePaths || [], action: data.action || "",
      commands: Array.isArray(data.commands) ? data.commands : [],
      tool: data.tool || "workspace_exec", turnId: data.turnId || "", seq: event.seq,
      text: resolvedApprovalText(data),
    });
  }
  return [...byKey.values()].sort((a, b) => a.seq - b.seq);
}
// Mount rebuilt lines into the timeline: before the result (assistant)
// message of the same turn when present, else appended in seq order.
// Already-mounted lines/cards for the action are never duplicated and
// a resolved card never re-expands.
export function mountResolvedApprovalLines(events, doc = globalThis.document) {
  const conv = doc?.querySelector?.("#conversation");
  if (!conv) return [];
  const mounted = [];
  for (const line of resolvedApprovalLinesFromEvents(events)) {
    let el = null;
    if (line.actionId) {
      const esc = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(String(line.actionId)) : String(line.actionId).replace(/["\\]/g, "\\$&");
      el = conv.querySelector?.(`.approval-card-resolved-line[data-action-id="${esc}"]`) || null;
      conv.querySelector?.(`.approval-card[data-action-id="${esc}"]`)?.remove?.();
    }
    // Reposition existing lines too (live=refresh): every resolved
    // line of the turn sits before the final body, in event seq
    // order — an interim body rendered between two cards must not
    // strand the second line after the final reply (14:30 order bug).
    const isNew = !el;
    if (isNew) el = createResolvedApprovalLine(line);
    else { el.textContent = line.text; el.remove?.(); }
    const escTurn = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(line.turnId) : line.turnId.replace(/["\\]/g, "\\$&");
    const resultMsg = line.turnId ? conv.querySelector?.(`.message.assistant[data-turn-id="${escTurn}"]`) : null;
    if (resultMsg && typeof conv.insertBefore === "function") conv.insertBefore(el, resultMsg);
    else if (resultMsg?.before) resultMsg.before(el);
    else conv.append(el);
    if (isNew) mounted.push(el);
  }
  return mounted;
}

// Full click chain for one card: feedback first (summary ticks, stream
// pre-opened by resumeApproval), POST, then resolve/settle. Errors are
// rethrown to the card's error row — never swallowed (23:41 bug).
export function createApprovalDecisionHandler({ card, taskId, targetRepo, api, workSummary, isCurrent, getTurnId, onResolved, onStreamEvent }) {
  return async ({ approvalCard, decision, cardEl, badgeEl, actionsEl }) => {
    if (!taskId || !targetRepo || !approvalCard.actionId) throw new Error("这张审批卡缺少任务信息，没法提交；请刷新对话后重试。");
    const turnId = getTurnId?.() || "";
    // Capture the subscription watermark BEFORE the decision POST:
    // the follow-up waiter must only settle on finished events after
    // this decision, never the replayed awaiting_approval park.
    const afterSeq = workSummary.lastSeq?.(taskId) || 0;
    const notBeforeMs = Date.now();
    if (decision === "approve") workSummary.resumeApproval(taskId, { repo: targetRepo, turnId, toolCallIds: approvalCard.toolCallIds || [], commands: approvalCard.commands || [] });
    let res;
    try { res = await api.approvalDecision(taskId, targetRepo, { actionId: approvalCard.actionId, decision }); }
    catch (err) {
      const data = err?.data || {};
      // Terminal server state (already decided / void / superseded):
      // collapse to the one-line summary, no red error row, card
      // never re-expands above 当前没有等待批准的操作.
      if (data.pendingActionCleared || ["no_pending_approval", "approval_void_task_stopped", "approval_action_mismatch"].includes(data.error || err?.code)) {
        resolveApprovalCardElement(cardEl, badgeEl, actionsEl, decision === "approve" ? "approved" : "rejected", approvalCard);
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
    // One-line summary keeps the card's timeline position; the final
    // result renders after it once chat.turn.finished lands (segment
    // 2: resumed model turns report in the next round, explicit turns
    // settle from the snapshot). Interim execution replies never
    // render as the final message.
    resolveApprovalCardElement(cardEl, badgeEl, actionsEl, res.decision === "approve" ? "approved" : "rejected", approvalCard);
    if (!isCurrent()) return;
    if (res.task) workSummary.track(res.task, { resubscribe: true });
    let final = res;
    if ((res.resumed || res.chatTurnState) && typeof api.waitChatTurn === "function") {
      final = { ...res, ...(await api.waitChatTurn({ repo: targetRepo, threadId: taskId, turnId: res.turnId || turnId, task: res.task || null, afterSeq, notBeforeMs, onStreamEvent: (event) => { workSummary.event?.(taskId, event); onStreamEvent?.(event); } })) };
      if (!isCurrent()) return;
      if (final.task) workSummary.track(final.task, { resubscribe: true });
    }
    if (final.chatTurnState === "awaiting_approval" && final.approvalCard) workSummary.settleApproval(taskId, { turnId: final.turnId || turnId });
    onResolved?.({ ...final, turnId: final.turnId || final.task?.lastTurnId || turnId, decision });
  };
}
