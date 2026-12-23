export function formatRelativeTime(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return Math.floor(diffSec / 60) + "分钟前";
  if (diffSec < 86400) return Math.floor(diffSec / 3600) + "小时前";
  return Math.floor(diffSec / 86400) + "天前";
}

export function statusColorKey(task) {
  const status = task?.status || "";
  if (status === "AWAITING_APPROVAL") return "awaiting";
  if (["FAILED", "BLOCKED", "TIMED_OUT"].includes(status)) return "failed";
  if (status === "DELIVERED") return "done";
  if (status === "CANCELLED") return "cancelled";
  return "active";
}

export function createHomeView({
  api,
  getAllowedRepos,
  getShowArchived,
  onNewChat,
  onOpenTask,
  onOpenItemMenu,
  onOpenTools,
  onOpenSettings,
}) {
  const homeView = document.querySelector("#home-view");
  const repoBtn = document.querySelector("#home-repo-btn");
  const repoLabel = document.querySelector("#home-repo-label");
  const repoMenu = document.querySelector("#home-repo-menu");
  const searchBtn = document.querySelector("#home-search-btn");
  const searchWrap = document.querySelector("#home-search-wrap");
  const searchInput = document.querySelector("#home-search-input");
  const settingsBtn = document.querySelector("#home-settings-btn");
  const refreshBtn = document.querySelector("#home-refresh-btn");
  const pluginsBadge = document.querySelector("#home-plugins-badge");
  const remoteBadge = document.querySelector("#home-remote-badge");
  const groupsRoot = document.querySelector("#project-groups");

  let selectedRepoFilter = "";
  let cachedTasks = [];

  function renderRepoMenu() {
    const repos = getAllowedRepos();
    repoMenu.replaceChildren();
    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = "popover-item" + (!selectedRepoFilter ? " active" : "");
    allBtn.textContent = "全部仓库";
    allBtn.addEventListener("click", () => {
      selectedRepoFilter = "";
      repoLabel.textContent = "全部仓库";
      repoMenu.hidden = true;
      renderGroups();
    });
    repoMenu.append(allBtn);
    for (const r of repos) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "popover-item" + (selectedRepoFilter === r ? " active" : "");
      btn.textContent = r;
      btn.addEventListener("click", () => {
        selectedRepoFilter = r;
        repoLabel.textContent = r;
        repoMenu.hidden = true;
        renderGroups();
      });
      repoMenu.append(btn);
    }
  }

  function renderGroups() {
    const repos = selectedRepoFilter ? [selectedRepoFilter] : getAllowedRepos();
    const query = searchInput.value.trim().toLowerCase();
    const showArchived = getShowArchived();
    groupsRoot.replaceChildren();

    if (!repos.length) {
      const empty = document.createElement("p");
      empty.className = "sheet-empty";
      empty.textContent = "暂无已授权仓库，请先完成登录。";
      groupsRoot.append(empty);
      return;
    }

    for (const repoName of repos) {
      const section = document.createElement("section");
      section.className = "repo-group";

      const head = document.createElement("div");
      head.className = "repo-group-head";
      const nameEl = document.createElement("strong");
      nameEl.className = "repo-group-name";
      nameEl.textContent = repoName;
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "repo-new-btn";
      addBtn.setAttribute("aria-label", "在 " + repoName + " 新建对话");
      addBtn.textContent = "+";
      addBtn.addEventListener("click", () => onNewChat(repoName));
      head.append(nameEl, addBtn);
      section.append(head);

      const items = cachedTasks.filter((t) => {
        if (t.repo !== repoName) return false;
        if (!showArchived && t.archived) return false;
        if (!query) return true;
        const text = ((t.customTitle || "") + " " + (t.instruction || "") + " " + t.taskId + " " + (t.prNumber || "")).toLowerCase();
        return text.includes(query);
      });

      if (items.length) {
        const list = document.createElement("div");
        list.className = "conv-list";
        for (const item of items) {
          list.append(buildConvRow(item));
        }
        section.append(list);
      }
      groupsRoot.append(section);
    }
  }

  function buildConvRow(item) {
    const row = document.createElement("div");
    row.className = "conv-row" + (item.archived ? " archived" : "");

    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "conv-main";

    const dot = document.createElement("span");
    dot.className = "conv-dot";
    dot.dataset.state = statusColorKey(item);

    const copy = document.createElement("div");
    copy.className = "conv-copy";
    const titleRow = document.createElement("div");
    titleRow.className = "conv-title-row";
    if (item.unread) {
      const u = document.createElement("span");
      u.className = "unread-dot";
      u.title = "未读";
      titleRow.append(u);
    }
    const title = document.createElement("span");
    title.className = "conv-title";
    title.textContent = item.customTitle || item.instruction || item.taskId;
    titleRow.append(title);
    if (item.pinned) {
      const pin = document.createElement("span");
      pin.className = "conv-pin";
      pin.textContent = "置顶";
      titleRow.append(pin);
    }
    const meta = document.createElement("div");
    meta.className = "conv-meta";
    const rel = formatRelativeTime(item.updatedAt || item.createdAt);
    meta.append(document.createTextNode(rel));
    if (item.prNumber) {
      meta.append(document.createTextNode(" · "));
      const prWrap = document.createElement("span");
      prWrap.className = "inline-pr-wrap";
      const dot = document.createElement("span");
      dot.className = "pr-status-dot";
      dot.dataset.status = item.mergeSha || item.prMerged ? "merged" : item.status === "CANCELLED" ? "closed" : "awaiting";
      dot.setAttribute("aria-hidden", "true");
      const prText = document.createElement("span");
      prText.className = "inline-link inline-pr";
      prText.textContent = "PR #" + item.prNumber;
      prWrap.append(dot, prText);
      meta.append(prWrap);
    }
    copy.append(titleRow, meta);
    mainBtn.append(dot, copy);

    let pressTimer = null;
    let longPressed = false;
    mainBtn.addEventListener("pointerdown", () => {
      longPressed = false;
      pressTimer = setTimeout(() => {
        longPressed = true;
        onOpenItemMenu(item);
      }, 500);
    });
    const cancelPress = () => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
    };
    mainBtn.addEventListener("pointerup", cancelPress);
    mainBtn.addEventListener("pointermove", cancelPress);
    mainBtn.addEventListener("pointercancel", cancelPress);
    mainBtn.addEventListener("click", () => {
      if (!longPressed) onOpenTask(item);
    });

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "conv-more-btn";
    moreBtn.setAttribute("aria-label", "对话操作菜单");
    moreBtn.textContent = "⋮";
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      onOpenItemMenu(item);
    });

    row.append(mainBtn, moreBtn);
    return row;
  }

  async function refresh() {
    refreshBtn.disabled = true;
    try {
      const [tasksRes, pluginsRes, runtimeRes] = await Promise.all([
        api.tasks().catch(() => ({ tasks: [] })),
        api.plugins().catch(() => null),
        api.runtimeStatus().catch(() => null),
      ]);
      cachedTasks = Array.isArray(tasksRes?.tasks) ? tasksRes.tasks : [];
      if (pluginsRes?.mcp) {
        pluginsBadge.textContent = pluginsRes.mcp.connected ? String(pluginsRes.mcp.toolCount || 0) : "离线";
      }
      if (runtimeRes) {
        remoteBadge.textContent = "在线";
      }
      renderRepoMenu();
      renderGroups();
    } finally {
      refreshBtn.disabled = false;
    }
  }

  repoBtn.addEventListener("click", () => {
    if (repoMenu.hidden) renderRepoMenu();
    repoMenu.hidden = !repoMenu.hidden;
    repoBtn.setAttribute("aria-expanded", String(!repoMenu.hidden));
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".home-repo-wrap")) {
      repoMenu.hidden = true;
      repoBtn.setAttribute("aria-expanded", "false");
    }
  });
  searchBtn.addEventListener("click", () => {
    searchWrap.hidden = !searchWrap.hidden;
    if (!searchWrap.hidden) searchInput.focus();
  });
  searchInput.addEventListener("input", renderGroups);
  settingsBtn.addEventListener("click", onOpenSettings);
  refreshBtn.addEventListener("click", refresh);
  document.querySelector("#home-plugins-row").addEventListener("click", () => onOpenTools("plugins"));
  document.querySelector("#home-remote-row").addEventListener("click", () => onOpenTools("remote"));

  function openRepoMenu() {
    renderRepoMenu();
    repoMenu.hidden = false;
    repoBtn.setAttribute("aria-expanded", "true");
  }

  function setSeedData({ tasks = [], pluginsCount = "", remoteOnline = false } = {}) {
    cachedTasks = Array.isArray(tasks) ? tasks : [];
    if (pluginsCount !== "") pluginsBadge.textContent = String(pluginsCount);
    if (remoteOnline) remoteBadge.textContent = "在线";
    renderRepoMenu();
    renderGroups();
  }

  return {
    show() { homeView.hidden = false; },
    hide() { homeView.hidden = true; },
    refresh,
    renderGroups,
    openRepoMenu,
    setSeedData,
    setDefaultRepoLabel() {
      if (!selectedRepoFilter) repoLabel.textContent = "全部仓库";
    },
  };
}
