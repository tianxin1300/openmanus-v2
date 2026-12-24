import { createIcon, shortRepoName, uniqueRepos } from "./icons.mjs";
export function formatRelativeTime(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return Math.floor(diffSec / 60) + "分钟前";
  if (diffSec < 86400) return Math.floor(diffSec / 3600) + "小时前";
  return Math.floor(diffSec / 86400) + "天";
}
export function statusColorKey(task) {
  if (task?.threadType === "chat" || task?.status === "CHAT") return "chat";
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
  getRepositories = () => [],
  isGitHubConnected = () => false,
  onConnectGitHub,
  onSelectRepository,
  onGitHubAppUpdated,
  t = (key) => key,
  getShowArchived,
  onNewChat,
  onEnterRepo,
  onOpenTask,
  onOpenItemMenu,
  onOpenTools,
  onOpenSettings,
  onOpenArchived,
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
  const pluginsDot = document.querySelector("#home-plugins-dot");
  const remoteDot = document.querySelector("#home-remote-dot");
  const groupsRoot = document.querySelector("#project-groups");
  const repoPickBtn = document.querySelector("#home-repo-pick-btn");
  const repoPickLabel = document.querySelector("#home-repo-pick-label");
  const repoSheet = document.querySelector("#repo-sheet");
  const repoSheetList = document.querySelector("#repo-sheet-list");
  const repoSheetClose = document.querySelector("#repo-sheet-close");
  const repoSheetHandle = document.querySelector("#repo-sheet-handle");
  const backdrop = document.querySelector("#sheet-backdrop");
  let selectedRepoFilter = "";
  let selectedComposerRepo = "";
  let pendingPickCallback = null;
  let cachedTasks = [];
  let tasksLoadError = "";
  let projectsExpanded = true;
  let chatsExpanded = true;
  function setStatusDot(dotEl, active) {
    if (!dotEl) return;
    dotEl.hidden = !active;
    if (active) dotEl.dataset.state = "online";
    else delete dotEl.dataset.state;
  }
  function setComposerRepo(nextRepo) {
    selectedComposerRepo = String(nextRepo || "").trim();
    if (repoPickLabel) {
      repoPickLabel.textContent = selectedComposerRepo ? (shortRepoName(selectedComposerRepo) || selectedComposerRepo) : (isGitHubConnected() ? "选择仓库" : t("connectToChoose"));
    }
    if (repoPickBtn) {
      repoPickBtn.dataset.selected = selectedComposerRepo ? "true" : "false";
      repoPickBtn.title = selectedComposerRepo || "选择仓库";
    }
    renderGroups();
  }
  function closeComposerRepoSheet() {
    pendingPickCallback = null;
    if (!repoSheet) return;
    repoSheet.hidden = true;
    repoSheet.style.transform = "";
    repoSheet.setAttribute("aria-hidden", "true");
    repoPickBtn?.setAttribute("aria-expanded", "false");
    if (backdrop) backdrop.hidden = true;
  }
  function renderRepoSheet() {
    if (!repoSheetList) return;
    const repos = isGitHubConnected() ? getRepositories() : [];
    repoSheetList.replaceChildren();
    if (!repos.length) {
      const note = document.createElement("p"); note.className = "sheet-empty"; note.textContent = t("connectHint");
      const connect = document.createElement("button"); connect.type = "button"; connect.className = "secondary-button"; connect.textContent = t("connect"); connect.addEventListener("click", () => onConnectGitHub?.());
      repoSheetList.append(note, connect); return;
    }
    for (const item of repos) {
      const r = item.fullName; const selected = selectedComposerRepo === r; const row = document.createElement("button");
      row.type = "button"; row.className = "repo-sheet-row" + (selected ? " is-selected" : ""); row.dataset.repo = r; row.setAttribute("role", "menuitemradio"); row.setAttribute("aria-checked", String(selected)); row.title = r;
      const icon = document.createElement("span"); icon.className = "sheet-row-icon"; icon.append(createIcon("folder", 16));
      const owner = document.createElement("small"); owner.className = "repo-owner-name"; owner.textContent = r.split("/")[0] + "/";
      const name = document.createElement("span"); name.className = "home-project-name"; name.textContent = r.split("/")[1] || r;
      const check = document.createElement("span"); check.className = "repo-sheet-check"; if (selected) check.append(createIcon("check", 16));
      row.append(icon, owner, name, check);
      row.addEventListener("click", async () => { if (onSelectRepository && !(await onSelectRepository(r))) return; const cb = pendingPickCallback; pendingPickCallback = null; setComposerRepo(r); closeComposerRepoSheet(); cb?.(r); });
      repoSheetList.append(row);
    }
  }
  function openComposerRepoSheet({ onPicked } = {}) {
    if (!repoSheet) return;
    pendingPickCallback = typeof onPicked === "function" ? onPicked : null;
    renderRepoSheet();
    if (backdrop) backdrop.hidden = false;
    repoSheet.hidden = false;
    repoSheet.setAttribute("aria-hidden", "false");
    repoPickBtn?.setAttribute("aria-expanded", "true");
  }
  function renderRepoMenu() {
    const repos = isGitHubConnected() ? getRepositories() : []; repoMenu.replaceChildren();
    if (!isGitHubConnected()) { repoLabel.textContent = t("connect"); const b = document.createElement("button"); b.type = "button"; b.className = "popover-item"; b.textContent = t("connect"); b.addEventListener("click", () => onConnectGitHub?.()); repoMenu.append(b); return; }
    if (repos.length === 1 && !selectedRepoFilter) { selectedRepoFilter = repos[0].fullName; repoLabel.textContent = repos[0].fullName; }
    if (repos.length > 1) { if (!selectedRepoFilter) repoLabel.textContent = "全部仓库"; const all = document.createElement("button"); all.type = "button"; all.className = "popover-item" + (!selectedRepoFilter ? " active" : ""); all.textContent = "全部仓库"; all.addEventListener("click", () => { selectedRepoFilter = ""; repoLabel.textContent = "全部仓库"; repoMenu.hidden = true; repoBtn.setAttribute("aria-expanded", "false"); renderGroups(); }); repoMenu.append(all); }
    for (const item of repos) { const r = item.fullName; const btn = document.createElement("button"); btn.type = "button"; btn.className = "popover-item" + (selectedRepoFilter === r ? " active" : ""); btn.textContent = r; btn.title = r; btn.dataset.repo = r; btn.addEventListener("click", async () => { if (onSelectRepository && !(await onSelectRepository(r))) return; selectedRepoFilter = r; repoLabel.textContent = r; repoMenu.hidden = true; repoBtn.setAttribute("aria-expanded", "false"); setComposerRepo(r); renderGroups(); }); repoMenu.append(btn); }
  }
  function makeGroupHeader(title, isExpanded, onToggle, onAdd = null) {
    const head = document.createElement("div");
    head.className = "home-group-head repo-group-head";
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "home-group-toggle";
    toggleBtn.setAttribute("aria-expanded", String(isExpanded));
    const label = document.createElement("span");
    label.className = "repo-group-name";
    label.textContent = title;
    toggleBtn.append(label, createIcon(isExpanded ? "chevronDown" : "chevronRight", 13));
    toggleBtn.addEventListener("click", onToggle);
    head.append(toggleBtn);
    if (typeof onAdd === "function") {
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "home-group-add";
      addBtn.setAttribute("aria-label", "在" + title + "新建");
      addBtn.append(createIcon("plus", 15));
      addBtn.addEventListener("click", onAdd);
      head.append(addBtn);
    }
    return head;
  }
  async function enterRepoWorkspace(repoName) {
    const next = String(repoName || "").trim(); if (!next || (onSelectRepository && !(await onSelectRepository(next)))) return;
    selectedRepoFilter = next; repoLabel.textContent = shortRepoName(next) || next; repoMenu.hidden = true; repoBtn.setAttribute("aria-expanded", "false");
    setComposerRepo(next); onEnterRepo?.(next); refresh();
  }
  function buildProjectRow(repoName) {
    const active = selectedRepoFilter === repoName;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "home-project-row" + (active ? " active" : "");
    btn.dataset.repo = repoName;
    btn.title = repoName;
    const icon = document.createElement("span");
    icon.className = "home-project-icon";
    icon.append(createIcon("folder", 15));
    const name = document.createElement("span");
    name.className = "home-project-name";
    name.textContent = shortRepoName(repoName) || repoName;
    btn.append(icon, name);
    btn.addEventListener("click", () => enterRepoWorkspace(repoName));
    return btn;
  }
  function renderGroups() {
    const allRepos = uniqueRepos(getAllowedRepos());
    const visibleRepos = selectedRepoFilter ? [selectedRepoFilter] : allRepos;
    const query = searchInput.value.trim().toLowerCase();
    const showArchived = getShowArchived();
    groupsRoot.replaceChildren();
    const projectSection = document.createElement("section");
    projectSection.className = "home-group repo-group";
    if (!allRepos.length) { const note = document.createElement("p"); note.className = "sheet-empty"; note.textContent = t("connectHint"); const connect = document.createElement("button"); connect.type = "button"; connect.className = "secondary-button"; connect.textContent = t("connect"); connect.addEventListener("click", () => onConnectGitHub?.()); projectSection.append(note, connect); }
    projectSection.append(
      makeGroupHeader(
        "项目",
        projectsExpanded,
        () => { projectsExpanded = !projectsExpanded; renderGroups(); },
        null
      )
    );
    if (projectsExpanded) {
      const projList = document.createElement("div");
      projList.className = "home-project-list";
      for (const r of visibleRepos) projList.append(buildProjectRow(r));
      projectSection.append(projList);
    }
    groupsRoot.append(projectSection);
    const matchesQuery = (t) => {
      if (selectedRepoFilter && t.repo !== selectedRepoFilter) return false;
      if (!query) return true;
      const text = ((t.customTitle || "") + " " + (t.instruction || "") + " " + t.taskId + " " + (t.prNumber || "")).toLowerCase();
      return text.includes(query);
    };
    const sortThreads = (list) => [...list].sort((a, b) => {
      const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
      return pinDiff !== 0 ? pinDiff : String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });
    const archivedItems = sortThreads(cachedTasks.filter((t) => t.archived && matchesQuery(t)));
    const items = sortThreads(cachedTasks.filter((t) => (showArchived || !t.archived) && matchesQuery(t)));
    const convSection = document.createElement("section");
    convSection.className = "home-group repo-group";
    convSection.append(
      makeGroupHeader(
        "对话",
        chatsExpanded,
        () => { chatsExpanded = !chatsExpanded; renderGroups(); },
        () => onNewChat?.()
      )
    );
    if (chatsExpanded) {
      if (tasksLoadError) {
        const err = document.createElement("p");
        err.className = "sheet-empty";
        err.textContent = "读取历史任务失败：" + tasksLoadError;
        convSection.append(err);
      }
      if (items.length) {
        const taskRepos = uniqueRepos(items.map((t) => t.repo).filter(Boolean));
        const grouped = !selectedRepoFilter && taskRepos.length > 1;
        const list = document.createElement("div");
        list.className = "conv-list";
        if (grouped) {
          for (const repoName of taskRepos) {
            const sub = document.createElement("div");
            sub.className = "conv-repo-subhead";
            sub.textContent = shortRepoName(repoName) || repoName;
            list.append(sub);
            for (const item of items.filter((t) => t.repo === repoName)) list.append(buildConvRow(item));
          }
          for (const item of items.filter((t) => !t.repo)) list.append(buildConvRow(item));
        } else {
          for (const item of items) list.append(buildConvRow(item));
        }
        convSection.append(list);
      }
      if (!showArchived && archivedItems.length) {
        const archBtn = document.createElement("button");
        archBtn.type = "button";
        archBtn.id = "home-archived-entry";
        archBtn.className = "home-archived-entry";
        archBtn.append(createIcon("archive", 14), document.createTextNode("已归档 (" + archivedItems.length + ")"), createIcon("chevronRight", 13));
        archBtn.addEventListener("click", () => onOpenArchived?.(archivedItems));
        convSection.append(archBtn);
      }
    }
    groupsRoot.append(convSection);
  }
  function buildConvRow(item) {
    const row = document.createElement("div");
    row.className = "conv-row" + (item.archived ? " archived" : "");
    row.dataset.taskId = item.taskId || "";
    if (item.unread) row.dataset.unread = "true";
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
    const repoShort = shortRepoName(item.repo);
    meta.append(document.createTextNode([repoShort, rel].filter(Boolean).join(" · ")));
    if (item.prNumber) {
      meta.append(document.createTextNode(" · "));
      const prWrap = document.createElement("span");
      prWrap.className = "inline-pr-wrap";
      const prDot = document.createElement("span");
      prDot.className = "pr-status-dot";
      prDot.dataset.status = item.mergeSha || item.prMerged ? "merged" : item.status === "CANCELLED" ? "closed" : "awaiting";
      prDot.setAttribute("aria-hidden", "true");
      const prText = document.createElement("span");
      prText.className = "inline-link inline-pr";
      prText.textContent = "PR #" + item.prNumber;
      prWrap.append(prDot, prText);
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
    moreBtn.append(createIcon("more", 17));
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
      const [tasksRes, pluginsRes, runtimeRes, githubRes] = await Promise.all([
        api.tasks().then((data) => ({ ok: true, data })).catch((err) => ({ ok: false, error: err })),
        api.plugins().catch(() => null), api.runtimeStatus().catch(() => null), api.githubApp().catch(() => null),
      ]);
      if (githubRes) { onGitHubAppUpdated?.(githubRes); if (repoSheet && !repoSheet.hidden) renderRepoSheet(); }
      if (tasksRes.ok) {
        cachedTasks = Array.isArray(tasksRes.data?.tasks) ? tasksRes.data.tasks : [];
        tasksLoadError = "";
      } else {
        tasksLoadError = tasksRes.error?.message || "加载失败";
      }
      setStatusDot(pluginsDot, Boolean(pluginsRes?.mcp?.connected));
      setStatusDot(remoteDot, Boolean(runtimeRes));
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
  repoPickBtn?.addEventListener("click", () => openComposerRepoSheet());
  repoSheetClose?.addEventListener("click", closeComposerRepoSheet);
  repoSheetHandle?.addEventListener("click", closeComposerRepoSheet);
  backdrop?.addEventListener("click", () => { if (repoSheet && !repoSheet.hidden) closeComposerRepoSheet(); });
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
    setStatusDot(pluginsDot, Number(pluginsCount) > 0);
    setStatusDot(remoteDot, Boolean(remoteOnline));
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
    setRepositories() { renderRepoMenu(); setComposerRepo(selectedComposerRepo); renderGroups(); if (repoSheet && !repoSheet.hidden) renderRepoSheet(); },
    patchTaskCache(taskId, patch) {
      cachedTasks = cachedTasks.map((t) => (t.taskId === taskId ? { ...t, ...patch } : t));
      renderGroups();
    },
    getSelectedRepo() { return selectedRepoFilter; },
    enterRepoWorkspace,
    getComposerRepo() { return selectedComposerRepo; },
    setComposerRepo,
    openComposerRepoSheet,
    closeComposerRepoSheet,
    setDefaultRepoLabel() {
      if (!selectedRepoFilter) repoLabel.textContent = "全部仓库";
    },
  };
}
export function bindComposerInputs({ form, textarea, openContextBtn, onOpenContext, onSubmitText }) {
  if (!form || !textarea) return;
  openContextBtn?.addEventListener("click", () => onOpenContext("main"));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = textarea.value.trim();
    if (!text) return;
    if (onSubmitText(text) === false) return;
    textarea.value = "";
    textarea.style.height = "auto";
  });
  textarea.addEventListener("input", () => {
    textarea.style.height = "auto";
    textarea.style.height = Math.min(140, textarea.scrollHeight) + "px";
    if (textarea.value === "/") { textarea.value = ""; onOpenContext("actions"); }
    else if (/(?:^|\s)@$/.test(textarea.value)) { textarea.value = textarea.value.replace(/@$/, ""); onOpenContext("mention"); }
  });
  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); form.requestSubmit(); }
  });
}
