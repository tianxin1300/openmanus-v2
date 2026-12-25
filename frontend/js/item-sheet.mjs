import { createIcon, shortRepoName, uniqueRepos } from "./icons.mjs";
import { t } from "./i18n.mjs";
import { formatThreadTranscript } from "./task-actions.mjs";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function bindDragClose(handle, sheet, closeFn) {
  let startY = null;
  handle.addEventListener("pointerdown", (e) => {
    startY = e.clientY;
    handle.setPointerCapture?.(e.pointerId);
  });
  handle.addEventListener("pointermove", (e) => {
    if (startY === null) return;
    sheet.style.transform = "translateY(" + Math.max(0, e.clientY - startY) + "px)";
  });
  handle.addEventListener("pointerup", (e) => {
    if (startY === null) return;
    const dy = e.clientY - startY;
    startY = null;
    if (dy > 44 || Math.abs(dy) < 5) closeFn();
    else sheet.style.transform = "";
  });
  handle.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") closeFn();
  });
}

function formatIsoTime(iso) {
  if (!iso) return "暂无";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

async function copyText(text) {
  if (!text) return false;
  if (navigator?.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand?.("copy");
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

export function createItemSheet({ api, getAllowedRepos, onChanged, onNotice, onMoved, onDeleted, onThreadUpdated, onOpenTask }) {
  const sheet = document.querySelector("#item-sheet");
  const backdrop = document.querySelector("#sheet-backdrop");
  const handle = document.querySelector("#item-sheet-handle");
  const headerEl = document.querySelector("#item-sheet-header") || document.querySelector("#item-sheet .sheet-header");
  const backBtn = document.querySelector("#item-sheet-back");
  const closeBtn = document.querySelector("#item-sheet-close");
  const titleEl = document.querySelector("#item-sheet-title");
  const body = document.querySelector("#item-sheet-body");
  let activeItem = null;
  let currentSubBack = null;
  let seedPluginsData = null;

  function close() {
    sheet.hidden = true;
    backdrop.hidden = true;
    sheet.style.transform = "";
    sheet.setAttribute("aria-hidden", "true");
    currentSubBack = null;
  }

  function setSubheader(title, onBack = null) {
    if (headerEl) headerEl.hidden = false;
    titleEl.textContent = title;
    currentSubBack = onBack || (() => renderMain());
    backBtn.hidden = false;
  }

  function makeMenuRow({ iconName, label, hasChevron = false, actionId = "", danger = false, onClick }) {
    const btn = el("button", "item-menu-row" + (danger ? " is-danger" : "")); btn.type = "button"; if (actionId) btn.dataset.action = actionId;
    const iconWrap = el("span", "item-menu-icon"); iconWrap.append(createIcon(iconName, 18));
    const copy = el("span", "item-menu-label", label);
    btn.append(iconWrap, copy);
    if (hasChevron) {
      const arrow = el("span", "item-menu-arrow"); arrow.append(createIcon("chevronRight", 15)); btn.append(arrow);
    }
    btn.addEventListener("click", onClick);
    return btn;
  }

  function makeKvRow(label, value, { linkUrl = "", mono = false } = {}) {
    const row = el("div", "plugins-kv-row");
    row.append(el("span", "plugins-kv-label", label));
    if (linkUrl) {
      const a = el("a", "plugins-kv-link" + (mono ? " plugins-mono" : ""), value);
      a.href = linkUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      row.append(a);
    } else {
      row.append(el("span", "plugins-kv-val" + (mono ? " plugins-mono" : ""), value));
    }
    return row;
  }

  function renderRename() {
    setSubheader(t("menuRename"));
    body.replaceChildren();
    const form = el("form", "item-subform");
    const input = el("input", "sheet-search");
    input.maxLength = 120;
    input.placeholder = t("renamePlaceholder");
    input.value = activeItem.customTitle || activeItem.instruction || "";
    const saveBtn = el("button", "primary-button", t("save"));
    saveBtn.type = "submit";
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      saveBtn.disabled = true;
      try {
        const res = await api.updateTask(activeItem.taskId, activeItem.repo, { customTitle: val });
        activeItem = { ...activeItem, ...(res?.task || {}), customTitle: val };
        onThreadUpdated?.(activeItem);
        close();
        await onChanged?.();
        onNotice?.(t("renamedToast"));
      } catch (error) {
        onNotice?.(t("renameFailed", { error: error.message }));
        saveBtn.disabled = false;
      }
    });
    form.append(input, saveBtn);
    body.append(form);
    setTimeout(() => input.focus(), 50);
  }

  function renderMove(fromPlugins = false) {
    setSubheader(fromPlugins ? t("rebindRepo") : t("menuMoveToGroup"), fromPlugins ? () => renderPlugins() : () => renderMain());
    body.replaceChildren();
    const repos = uniqueRepos([...(getAllowedRepos?.() || []), activeItem.repo]);
    const list = el("div", "item-menu-stack");
    let hasOther = false;
    for (const r of repos) {
      const current = r === activeItem.repo;
      if (!current) hasOther = true;
      const btn = el("button", "repo-sheet-row" + (current ? " is-selected" : ""));
      btn.type = "button";
      btn.dataset.repo = r;
      const iconWrap = el("span", "sheet-row-icon");
      iconWrap.append(createIcon("folder", 16));
      const copy = el("span", "plugins-repo-copy");
      copy.append(el("strong", "", shortRepoName(r) || r), el("small", "", r));
      const right = el("span", "repo-sheet-check");
      if (current) right.append(createIcon("check", 16));
      btn.append(iconWrap, copy, right);
      btn.addEventListener("click", async () => {
        if (current) return;
        btn.disabled = true;
        try {
          const res = await api.moveTask(activeItem.taskId, activeItem.repo, r);
          activeItem = { ...activeItem, ...(res?.task || {}), repo: r, movedFromRepo: activeItem.repo };
          onMoved?.({ taskId: activeItem.taskId, repo: r, task: activeItem, summary: res?.summary });
          await onChanged?.();
          onNotice?.(t("movedToast", { repo: shortRepoName(r) || r }));
          if (fromPlugins) await renderPlugins();
          else close();
        } catch (error) {
          onNotice?.(t("moveFailed", { error: error.message }));
          btn.disabled = false;
        }
      });
      list.append(btn);
    }
    body.append(list);
    if (!hasOther) body.append(el("p", "sheet-empty", t("singleRepoMoveEmpty")));
  }

  function renderCopyFallback(text) {
    setSubheader(t("menuCopy"));
    body.replaceChildren();
    const wrap = el("div", "item-subform");
    const ta = el("textarea", "copy-preview-box");
    ta.readOnly = true;
    ta.rows = 8;
    ta.value = text;
    const copyBtn = el("button", "primary-button", t("copyTranscriptBtn"));
    copyBtn.type = "button";
    copyBtn.addEventListener("click", async () => {
      const ok = await copyText(text);
      if (ok) {
        close();
        onNotice?.(t("copiedToast"));
      } else {
        ta.focus();
        ta.select();
        onNotice?.(t("copyFallbackHint"));
      }
    });
    wrap.append(ta, copyBtn);
    body.append(wrap);
  }

  async function handleCopy() {
    let full = activeItem;
    if (!Array.isArray(full.messages) || !full.messages.length) {
      try {
        full = await api.task(activeItem.taskId, activeItem.repo);
      } catch {}
    }
    const text = formatThreadTranscript(full) || activeItem.customTitle || activeItem.instruction || activeItem.taskId;
    const ok = await copyText(text);
    if (ok) {
      close();
      onNotice?.(t("copiedToast"));
    } else {
      renderCopyFallback(text);
    }
  }

  function renderDeploymentHistory(dep) {
    setSubheader("部署记录", () => renderPlugins());
    body.replaceChildren();
    const list = el("div", "deploy-history-list");
    const records = Array.isArray(dep?.deployments) ? dep.deployments : [];
    if (!records.length) {
      const msg = dep?.apiError
        ? "部署记录查询受限：" + dep.apiError
        : "暂无部署记录（未配置 Cloudflare 查询凭据或无历史记录）。";
      body.append(el("p", "sheet-empty", msg));
      return;
    }
    for (const d of records) {
      const card = el("div", "plugins-card");
      card.append(makeKvRow("Version", d.versionId || "—", { mono: true }));
      card.append(makeKvRow("Deployment", d.deploymentId ? d.deploymentId.slice(0, 14) : "—", { mono: true }));
      card.append(makeKvRow("部署时间", formatIsoTime(d.createdOn)));
      if (d.source) card.append(makeKvRow("来源", d.source));
      list.append(card);
    }
    body.append(list);
  }

  async function renderPlugins() {
    setSubheader(t("menuPlugins"));
    body.replaceChildren(el("p", "sheet-empty", "正在读取仓库与部署真实状态…"));
    try {
      const data = seedPluginsData || (await api.taskPlugins(activeItem.taskId, activeItem.repo));
      body.replaceChildren();
      const wrap = el("div", "plugins-panel");
      const repoInfo = data?.repository || {};
      const pr = repoInfo.pr || {};
      const repoCard = el("div", "plugins-card");
      repoCard.append(el("div", "plugins-section-title", "仓库外接状态"));
      repoCard.append(makeKvRow("名称", repoInfo.name || activeItem.repo || "—", { mono: true }));
      const branchLabel = (repoInfo.branch || "main") + (repoInfo.isDefaultBranch ? " (默认)" : "");
      repoCard.append(makeKvRow("分支", branchLabel, { mono: true }));
      if (repoInfo.branchHeadSha) {
        repoCard.append(makeKvRow("Head SHA", repoInfo.branchHeadSha.slice(0, 10), { mono: true }));
      }
      if (repoInfo.branchLiveError) {
        repoCard.append(el("p", "plugins-note", "分支实时状态：" + repoInfo.branchLiveError));
      }
      repoCard.append(makeKvRow("PR 状态", pr.statusLabel || "未创建", { linkUrl: pr.url || "" }));
      const repoActions = el("div", "plugins-actions");
      const rebindBtn = el("button", "secondary-button", t("rebindRepo"));
      rebindBtn.type = "button";
      rebindBtn.id = "plugins-rebind-repo-btn";
      rebindBtn.addEventListener("click", () => renderMove(true));
      repoActions.append(rebindBtn);
      repoCard.append(repoActions);

      const dep = data?.deployment || {};
      const depCard = el("div", "plugins-card");
      depCard.append(el("div", "plugins-section-title", "部署状态"));
      depCard.append(makeKvRow("目标", dep.target || "openmanus-v2", { mono: true }));
      depCard.append(makeKvRow("最近 Version", dep.latestVersionId || "暂无", { mono: true }));
      depCard.append(makeKvRow("部署时间", formatIsoTime(dep.latestDeployedAt)));
      if (dep.taskDeployedVersionId) {
        depCard.append(makeKvRow("本线程 Version", dep.taskDeployedVersionId, { mono: true }));
      }
      if (dep.apiError) {
        depCard.append(el("p", "plugins-note", "部署查询提示：" + dep.apiError));
      }
      const depActions = el("div", "plugins-actions");
      const histBtn = el("button", "secondary-button", "查看部署记录");
      histBtn.type = "button";
      histBtn.id = "plugins-deploy-history-btn";
      histBtn.addEventListener("click", () => renderDeploymentHistory(dep));
      depActions.append(histBtn);
      depCard.append(depActions);

      const mcp = data?.mcp || {};
      const mcpCard = el("div", "plugins-card");
      mcpCard.append(makeKvRow(mcp.service || "my-github-mcp", mcp.connected ? ("在线 · " + mcp.toolCount + " 工具") : "离线"));

      wrap.append(repoCard, depCard, mcpCard);
      body.append(wrap);
    } catch (error) {
      body.replaceChildren(el("p", "sheet-empty", "状态读取失败：" + error.message));
    }
  }

  function renderDeleteConfirm() {
    setSubheader(t("deleteConfirmTitle"));
    body.replaceChildren();
    const box = el("div", "delete-confirm-box");
    const errEl = el("p", "delete-confirm-error"); errEl.hidden = true;
    const actions = el("div", "delete-confirm-actions");
    const cancelBtn = el("button", "secondary-button", t("cancel")); cancelBtn.type = "button";
    const confirmBtn = el("button", "danger-button", t("deleteConfirmBtn")); confirmBtn.type = "button"; confirmBtn.id = "item-delete-confirm-btn";
    const runningStatuses = new Set(["RECEIVED", "CONTEXT_BOUND", "PLANNED", "AUTHORIZED", "ASSIGNED", "EXECUTING", "VERIFYING"]);
    const isRunning = runningStatuses.has(activeItem.status);
    cancelBtn.addEventListener("click", () => renderMain());
    confirmBtn.addEventListener("click", async () => {
      cancelBtn.disabled = true; confirmBtn.disabled = true; confirmBtn.textContent = t("deleting"); errEl.hidden = true;
      try {
        await api.deleteTask(activeItem.taskId, activeItem.repo, isRunning ? { stopFirst: true } : {});
        const deleted = activeItem;
        onDeleted?.(deleted); close(); await onChanged?.(); onNotice?.(t("deletedToast"));
      } catch (error) {
        const msg = error?.code === "task_running_not_deletable" ? t("deleteRunningError") : t("deleteFailed", { error: error.message });
        errEl.textContent = msg; errEl.hidden = false; onNotice?.(msg);
        cancelBtn.disabled = false; confirmBtn.disabled = false; confirmBtn.textContent = t("deleteConfirmBtn");
      }
    });
    actions.append(cancelBtn, confirmBtn);
    const hintText = isRunning ? t("bgDeleteRunningHint") + " " + t("deleteConfirmHint") : t("deleteConfirmHint");
    box.append(el("p", "delete-confirm-target", activeItem.customTitle || activeItem.instruction || activeItem.taskId), el("p", "delete-confirm-hint", hintText), errEl, actions);
    body.append(box);
  }

  function renderMain() {
    if (headerEl) headerEl.hidden = true;
    backBtn.hidden = true;
    currentSubBack = null;
    body.replaceChildren();
    const root = el("div", "item-menu-root");
    const stack = el("div", "item-menu-stack");
    stack.append(makeMenuRow({ iconName: "edit", label: t("menuRename"), actionId: "rename", onClick: renderRename }));
    stack.append(makeMenuRow({
      iconName: "pin",
      label: activeItem.pinned ? t("menuUnpin") : t("menuPin"),
      actionId: "pin",
      onClick: async () => {
        try {
          const nextVal = !activeItem.pinned;
          const res = await api.updateTask(activeItem.taskId, activeItem.repo, { pinned: nextVal });
          activeItem = { ...activeItem, ...(res?.task || {}), pinned: nextVal };
          onThreadUpdated?.(activeItem);
          close();
          await onChanged?.();
          onNotice?.(nextVal ? t("pinnedToast") : t("unpinnedToast"));
        } catch (error) {
          onNotice?.(t("actionFailed", { error: error.message }));
        }
      },
    }));
    stack.append(makeMenuRow({
      iconName: "markUnread",
      label: activeItem.unread ? t("menuMarkRead") : t("menuMarkUnread"),
      actionId: "unread",
      onClick: async () => {
        try {
          const nextVal = !activeItem.unread;
          const res = await api.updateTask(activeItem.taskId, activeItem.repo, { unread: nextVal });
          activeItem = { ...activeItem, ...(res?.task || {}), unread: nextVal };
          onThreadUpdated?.(activeItem);
          close();
          await onChanged?.();
          onNotice?.(nextVal ? t("markedUnreadToast") : t("markedReadToast"));
        } catch (error) {
          onNotice?.(t("actionFailed", { error: error.message }));
        }
      },
    }));
    stack.append(makeMenuRow({
      iconName: "archive",
      label: activeItem.archived ? t("menuUnarchive") : t("menuArchive"),
      actionId: "archive",
      onClick: async () => {
        try {
          const nextVal = !activeItem.archived;
          const res = await api.updateTask(activeItem.taskId, activeItem.repo, { archived: nextVal });
          activeItem = { ...activeItem, ...(res?.task || {}), archived: nextVal };
          onThreadUpdated?.(activeItem);
          close();
          await onChanged?.();
          onNotice?.(nextVal ? t("archivedToast") : t("unarchivedToast"));
        } catch (error) {
          onNotice?.(t("actionFailed", { error: error.message }));
        }
      },
    }));
    stack.append(makeMenuRow({
      iconName: "folder",
      label: t("menuMoveToGroup"),
      hasChevron: true,
      actionId: "move",
      onClick: () => renderMove(false),
    }));
    root.append(
      stack,
      el("div", "item-menu-divider"),
      makeMenuRow({ iconName: "copy", label: t("menuCopy"), hasChevron: true, actionId: "copy", onClick: handleCopy }),
      el("div", "item-menu-divider"),
      makeMenuRow({ iconName: "puzzle", label: t("menuPlugins"), hasChevron: true, actionId: "plugins", onClick: renderPlugins }),
      el("div", "item-menu-divider"),
      makeMenuRow({ iconName: "trash", label: t("menuDelete"), actionId: "delete", danger: true, onClick: renderDeleteConfirm }),
    );
    body.append(root);
  }

  function openArchived(items = []) {
    activeItem = null;
    if (headerEl) headerEl.hidden = false;
    backBtn.hidden = true;
    currentSubBack = null;
    titleEl.textContent = "已归档";
    const list = [...items];
    const paintArchived = () => {
      body.replaceChildren();
      if (!list.length) {
        body.append(el("p", "sheet-empty", "暂无已归档对话。"));
        return;
      }
      const box = el("div", "archived-list");
      for (const item of list) {
        const row = el("div", "archived-row");
        const openBtn = el("button", "archived-open-btn");
        openBtn.type = "button";
        openBtn.append(
          el("strong", "", item.customTitle || item.instruction || item.taskId),
          el("small", "", [shortRepoName(item.repo), formatIsoTime(item.updatedAt || item.createdAt)].filter(Boolean).join(" · "))
        );
        openBtn.addEventListener("click", () => {
          close();
          onOpenTask?.(item);
        });
        const restoreBtn = el("button", "secondary-button archived-restore-btn", "恢复");
        restoreBtn.type = "button";
        restoreBtn.addEventListener("click", async () => {
          restoreBtn.disabled = true;
          try {
            await api.updateTask(item.taskId, item.repo, { archived: false });
            const idx = list.findIndex((x) => x.taskId === item.taskId);
            if (idx >= 0) list.splice(idx, 1);
            paintArchived();
            await onChanged?.();
            onNotice?.("已恢复对话");
            if (!list.length) close();
          } catch (error) {
            onNotice?.("恢复失败：" + error.message);
            restoreBtn.disabled = false;
          }
        });
        row.append(openBtn, restoreBtn);
        box.append(row);
      }
      body.append(box);
    };
    paintArchived();
    backdrop.hidden = false; sheet.hidden = false; sheet.setAttribute("aria-hidden", "false");
  }

  function open(item, options = {}) {
    activeItem = item;
    if (options.view === "plugins") renderPlugins();
    else if (options.view === "delete") renderDeleteConfirm();
    else renderMain();
    backdrop.hidden = false; sheet.hidden = false; sheet.setAttribute("aria-hidden", "false");
  }

  backdrop.addEventListener("click", () => { if (!sheet.hidden) close(); });
  closeBtn.addEventListener("click", close);
  backBtn.addEventListener("click", () => {
    if (typeof currentSubBack === "function") currentSubBack();
    else renderMain();
  });
  bindDragClose(handle, sheet, close);
  return { open, openArchived, close, setSeedPlugins(data) { seedPluginsData = data; } };
}
