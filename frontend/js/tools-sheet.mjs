import { createFileBadge } from "./icons.mjs";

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

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createToolsSheet({ api, getRepo, getTask, onMentionFile, onOpenFileViewer, t = (key) => key, getGitHubApp = () => null, onConnectGitHub, onGitHubAppUpdated }) {
  const sheet = document.querySelector("#tools-sheet");
  const backdrop = document.querySelector("#sheet-backdrop");
  const handle = document.querySelector("#tools-handle");
  const backBtn = document.querySelector("#tools-back");
  const closeBtn = document.querySelector("#tools-close");
  const titleEl = document.querySelector("#tools-title");
  const searchEl = document.querySelector("#tools-search");
  const mainView = document.querySelector("#tools-main");
  const subView = document.querySelector("#tools-subview");

  let view = "main";
  let fileListCache = [];
  let logsCache = [];
  let pluginsCache = null;
  let logTimer = null;

  const TITLES = { main: "工具", review: "审查", files: "打开文件", fileView: "文件", terminal: t("execLogs"), preview: t("preview"), plugins: "插件", remote: "遥控" };
  const termRow = document.querySelector("#tool-row-terminal");
  if (termRow) { termRow.dataset.kw = t("execLogsKeywords"); const lbl = termRow.querySelector("strong"); if (lbl) lbl.textContent = t("execLogs"); termRow.setAttribute("aria-label", t("execLogs")); }

  function stopLogTimer() {
    if (logTimer) {
      clearInterval(logTimer);
      logTimer = null;
    }
  }

  function close() {
    stopLogTimer();
    sheet.hidden = true;
    backdrop.hidden = true;
    sheet.style.transform = "";
    sheet.setAttribute("aria-hidden", "true");
  }

  function setView(next, customTitle) {
    view = next;
    stopLogTimer();
    mainView.hidden = next !== "main";
    subView.hidden = next === "main";
    backBtn.hidden = next === "main";
    searchEl.hidden = !["main", "files", "terminal", "plugins"].includes(next);
    titleEl.textContent = customTitle || TITLES[next] || "工作区工具";
    if (next === "main") filterMainRows();
  }

  function filterMainRows() {
    const q = searchEl.value.trim().toLowerCase();
    for (const row of mainView.querySelectorAll(".sheet-row")) {
      const text = (row.textContent + " " + (row.dataset.kw || "")).toLowerCase();
      row.hidden = Boolean(q && !text.includes(q));
    }
  }

  function renderFilesSublist() {
    const q = searchEl.value.trim().toLowerCase();
    subView.replaceChildren();
    const list = fileListCache.filter((f) => !q || f.path.toLowerCase().includes(q)).slice(0, 100);
    if (!list.length) {
      subView.append(el("p", "sheet-empty", "没有匹配的仓库文件。"));
      return;
    }
    const wrap = el("div", "sheet-sublist");
    for (const file of list) {
      const btn = el("button", "sheet-subitem");
      btn.type = "button";
      const left = el("span", "subitem-left");
      left.append(createFileBadge(file.path), el("span", "subitem-title", file.path));
      btn.append(
        left,
        el("span", "row-status-muted", file.size ? Math.max(1, Math.round(file.size / 1024)) + "KB" : "")
      );
      btn.addEventListener("click", () => {
        if (onOpenFileViewer) { close(); onOpenFileViewer(file.path, "full"); }
        else openSingleFile(file.path);
      });
      wrap.append(btn);
    }
    subView.append(wrap);
  }

  async function openSingleFile(path) {
    setView("fileView", path);
    subView.replaceChildren(el("p", "sheet-empty", "正在读取文件…"));
    try {
      const data = await api.repoFile(getRepo(), path);
      subView.replaceChildren();
      const card = el("div", "code-card");
      const head = el("div", "code-card-head");
      const acts = el("div", "tool-inline-actions");
      const copyBtn = el("button", "code-copy-btn", "复制");
      copyBtn.type = "button";
      copyBtn.addEventListener("click", () => {
        navigator?.clipboard?.writeText?.(data.content || "").then(() => { copyBtn.textContent = "已复制"; });
      });
      const mentionBtn = el("button", "code-copy-btn", "@引用");
      mentionBtn.type = "button";
      mentionBtn.addEventListener("click", () => {
        onMentionFile?.(path);
        close();
      });
      acts.append(mentionBtn, copyBtn);
      head.append(el("span", "code-lang", path), acts);
      const pre = el("pre");
      pre.append(el("code", "", data.content || ""));
      card.append(head, pre);
      subView.append(card);
    } catch (error) {
      subView.replaceChildren(el("p", "sheet-empty", "读取失败：" + error.message));
    }
  }

  async function openReview() {
    setView("review");
    const task = getTask();
    if (!task) {
      subView.replaceChildren(el("p", "sheet-empty", "当前未选中任务，请先启动或打开一个任务查看 Diff。"));
      return;
    }
    subView.replaceChildren(el("p", "sheet-empty", "正在加载 Diff…"));
    try {
      const data = await api.diff(task.taskId, task.repo || getRepo());
      const files = Array.isArray(data?.diff) ? data.diff : [];
      subView.replaceChildren();
      if (!files.length) {
        subView.append(el("p", "sheet-empty", "当前任务暂无文件改动 Diff。"));
        return;
      }
      subView.append(el("p", "sheet-meta-note", "共 " + files.length + " 个文件变更"));
      for (const file of files) {
        const box = el("section", "diff-file");
        box.append(el("h3", "", (file.status || "changed") + ": " + (file.path || "")));
        const pre = el("pre");
        if (typeof file.before === "string" && file.before.length > 0) {
          for (const line of file.before.split("\n")) pre.append(el("span", "diff-removed", "- " + line + "\n"));
        }
        if (typeof file.after === "string" && file.after.length > 0) {
          for (const line of file.after.split("\n")) pre.append(el("span", "diff-added", "+ " + line + "\n"));
        }
        box.append(pre);
        subView.append(box);
      }
    } catch (error) {
      subView.replaceChildren(el("p", "sheet-empty", "Diff 读取失败：" + error.message));
    }
  }

  async function openFiles() {
    setView("files");
    const repo = getRepo();
    if (!repo) {
      subView.replaceChildren(el("p", "sheet-empty", "请先选择仓库。"));
      return;
    }
    subView.replaceChildren(el("p", "sheet-empty", "正在加载仓库文件树…"));
    try {
      const data = await api.repoFiles(repo);
      fileListCache = Array.isArray(data.files) ? data.files : [];
      renderFilesSublist();
    } catch (error) {
      subView.replaceChildren(el("p", "sheet-empty", "文件树加载失败：" + error.message));
    }
  }

  function renderLogs() {
    const q = searchEl.value.trim().toLowerCase();
    const list = logsCache.filter((l) => !q || (l.type + " " + JSON.stringify(l.payload || {})).toLowerCase().includes(q));
    subView.replaceChildren();
    const box = el("div", "terminal-log");
    if (!list.length) {
      box.append(el("p", "sheet-empty", t("execLogsEmpty")));
    } else {
      for (const item of list) {
        const line = el("div", "term-line");
        const ts = item.occurredAt ? new Date(item.occurredAt).toLocaleTimeString([], { hour12: false }) : "";
        const meta = el("span", "term-ts", ts);
        const type = el("span", "term-type", item.type || "event");
        const payloadText = item.payload && Object.keys(item.payload).length ? " " + JSON.stringify(item.payload) : "";
        const msg = el("span", "term-payload", payloadText);
        line.append(meta, type, msg);
        box.append(line);
      }
    }
    subView.append(box);
    box.scrollTop = box.scrollHeight;
  }

  async function openTerminal() {
    setView("terminal");
    const task = getTask();
    if (!task) {
      subView.replaceChildren(el("p", "sheet-empty", t("execLogsEmptyNoTask")));
      return;
    }
    const fetchLogs = async () => {
      try {
        const data = await api.logs(task.taskId, task.repo || getRepo());
        logsCache = Array.isArray(data.logs) ? data.logs : [];
        if (view === "terminal") renderLogs();
      } catch (error) {
        if (view === "terminal") subView.replaceChildren(el("p", "sheet-empty", t("execLogsFailed", { error: error.message })));
      }
    };
    subView.replaceChildren(el("p", "sheet-empty", t("execLogsLoading")));
    await fetchLogs();
    logTimer = setInterval(fetchLogs, 2500);
  }

  async function openPreview() {
    setView("preview");
    subView.replaceChildren(el("p", "sheet-empty", t("previewLoading")));
    const task = getTask();
    const [diffRes, runtime] = await Promise.all([
      task && api?.diff ? api.diff(task.taskId, task.repo || getRepo()).catch((err) => ({ __err: err })) : Promise.resolve(null),
      api?.runtimeStatus ? api.runtimeStatus().catch(() => null) : Promise.resolve(null),
    ]);
    if (view !== "preview") return;
    subView.replaceChildren();
    const diffData = diffRes && !diffRes.__err ? diffRes : (Array.isArray(task?.diff) ? { branch: task.branch || "main", headSha: task.headSha || "", diff: task.diff } : null);
    const files = Array.isArray(diffData?.diff) ? diffData.diff : [];
    const refLabel = diffData?.headSha ? diffData.headSha.slice(0, 8) : (diffData?.branch || task?.branch || "");
    if (!task) {
      subView.append(el("p", "sheet-empty", t("previewEmptyNoTask")));
    } else if (diffRes?.__err && !files.length) {
      subView.append(el("p", "sheet-empty", t("previewLoadFailed", { error: diffRes.__err.message })));
    } else if (!files.length) {
      subView.append(el("p", "sheet-empty", t("previewEmptyNoDiff")));
    } else {
      const head = el("div", "preview-section-head");
      head.append(el("strong", "", t("previewChangedFiles") + " (" + files.length + ")"));
      if (refLabel) head.append(el("small", "", t("previewBranchRef", { ref: refLabel })));
      subView.append(head);
      const list = el("div", "preview-file-list");
      for (const file of files) {
        const row = el("button", "preview-file-row");
        row.type = "button";
        const isMd = /\.md$/i.test(file.path || "");
        row.append(createFileBadge(file.path), el("span", "preview-file-path", file.path), el("span", "preview-file-tag", isMd ? t("previewRendered") : (file.status || "diff")));
        row.addEventListener("click", () => { close(); onOpenFileViewer?.(file.path, isMd ? "full" : "diff", diffData); });
        list.append(row);
      }
      subView.append(list);
    }
    const rawPr = String(task?.pr?.url || task?.prUrl || ""); const prUrl = /^https?:\/\//i.test(rawPr) ? rawPr : "";
    if (prUrl || runtime) {
      const sec = el("div", "preview-secondary");
      sec.append(el("small", "preview-secondary-title", t("previewSecondaryLinks")));
      if (prUrl) {
        const a = el("a", "preview-secondary-link", (task.pr?.number ? "PR #" + task.pr.number + " · " : "") + t("previewOpenPr"));
        a.href = prUrl; a.target = "_blank"; a.rel = "noopener noreferrer"; sec.append(a);
      }
      if (runtime) {
        const site = el("a", "preview-secondary-link", t("previewLiveSite") + (runtime.versionId ? " (" + runtime.versionId.slice(0, 8) + ")" : ""));
        site.href = location.origin + "/"; site.target = "_blank"; site.rel = "noopener noreferrer"; sec.append(site);
      }
      subView.append(sec);
    }
  }

  function rememberReturn() {
    try { sessionStorage.setItem("v2_github_return", "repo_settings"); } catch {}
  }
  function openRepositorySettings({ notice = "", noticeTone = "info" } = {}) {
    document.querySelector(".github-repositories-dialog")?.remove();
    const github = getGitHubApp() || { repositories: [] };
    const raw = Array.isArray(github.repositories) ? github.repositories : [];
    const repositories = [...raw.filter((r) => r.selected), ...raw.filter((r) => !r.selected)];
    const dialog = el("dialog", "diff-dialog github-repositories-dialog");
    const header = el("div", "dialog-head");
    header.append(el("strong", "", t("manageRepositories")));
    const close = el("button", "quiet-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", t("close"));
    close.addEventListener("click", () => dialog.close());
    header.append(close);
    const content = el("div", "diff-content github-repository-content");
    if (notice) content.append(el("p", "sheet-meta-note github-repository-notice" + (noticeTone === "error" ? " is-error" : ""), notice));
    content.append(el("p", "sheet-meta-note", t("manageRepositoriesHint")));
    const list = el("div", "github-repository-list");
    if (!repositories.length) list.append(el("p", "sheet-empty", t("noRepositories")));
    for (const repository of repositories) {
      const row = el("label", "github-repository-row");
      const checkbox = el("input", "github-repository-check");
      checkbox.type = "checkbox"; checkbox.value = String(repository.id); checkbox.checked = Boolean(repository.selected);
      row.append(checkbox, el("span", "github-repository-name", repository.fullName || ""));
      list.append(row);
    }
    const error = el("p", "sheet-empty github-repository-error");
    error.hidden = true;
    content.append(list, error);
    const actions = el("div", "github-repository-actions");
    const settingsUrl = String(github.installationSettingsUrl || "");
    if (settingsUrl) {
      try {
        const parsed = new URL(settingsUrl);
        if (parsed.origin === "https://github.com") {
          const settings = el("a", "secondary-button", t("openInstallationSettings"));
          settings.href = parsed.href;
          settings.addEventListener("click", rememberReturn);
          actions.append(settings);
        }
      } catch {}
    }
    const reconnect = el("button", "secondary-button", t("reconnect"));
    reconnect.type = "button";
    reconnect.addEventListener("click", () => { rememberReturn(); dialog.close(); onConnectGitHub?.(); });
    const save = el("button", "primary-button", t("save"));
    save.type = "button";
    save.disabled = repositories.length === 0;
    save.addEventListener("click", async () => {
      const selectedRepositoryIds = [...list.querySelectorAll("input[type=checkbox]:checked")].map((input) => input.value);
      save.disabled = true;
      save.textContent = t("saving");
      error.hidden = true;
      try {
        await api.updateGitHubAppRepositories(selectedRepositoryIds);
        const updated = await api.githubApp();
        onGitHubAppUpdated?.(updated, { refreshHome: true });
        dialog.close();
      } catch {
        error.textContent = t("saveFailed");
        error.hidden = false;
        save.disabled = false;
        save.textContent = t("save");
      }
    });
    actions.append(reconnect, save);
    dialog.append(header, content, actions);
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.showModal();
  }

  function renderPluginsList() {
    const q = searchEl.value.trim().toLowerCase();
    const mcp = pluginsCache?.mcp || { service: "my-github-mcp", connected: false, tools: [] };
    const github = getGitHubApp() || { status: "not_connected", repositories: [] };
    subView.replaceChildren();
    const card = el("section", "cfg-group github-app-card");
    const head = el("div", "cfg-row");
    head.append(el("span", "cfg-row-label", t("github")), el("span", "row-status-muted", github.status === "connected" ? t("connected") : t("notConnected")));
    card.append(head);
    if (github.status === "connected") {
      const account = el("div", "cfg-row");
      account.append(el("span", "cfg-row-label", t("account")), el("span", "row-status-muted", github.account?.login || "—"));
      card.append(account);
      const count = el("div", "cfg-row");
      const selectedCount = (github.repositories || []).filter((repo) => repo.selected).length;
      count.append(el("span", "cfg-row-label", t("repositoryCount", { count: selectedCount })));
      card.append(count);
    } else {
      card.append(el("p", "sheet-meta-note", github.appConfigured === false ? t("connectUnavailable") : t("connectHint")));
      const connect = el("button", "secondary-button", t("connect"));
      connect.type = "button";
      connect.addEventListener("click", () => { connect.disabled = true; onConnectGitHub?.(); });
      card.append(connect);
    }
    if (github.status === "connected") {
      card.classList.add("is-clickable");
      card.setAttribute("role", "button");
      card.setAttribute("tabindex", "0");
      card.setAttribute("aria-haspopup", "dialog");
      card.addEventListener("click", openRepositorySettings);
      card.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openRepositorySettings(); }
      });
    }
    subView.append(card);
    const mcpTools = Array.isArray(mcp.tools) ? mcp.tools : [];
    const realCount = typeof mcp.toolCount === "number" ? mcp.toolCount : mcpTools.length;
    const statusRow = el("div", "cfg-row");
    statusRow.append(el("span", "cfg-row-label", mcp.service || "my-github-mcp"));
    statusRow.append(el("span", "row-status-muted", mcp.connected ? String(realCount) : t("offline")));
    subView.append(statusRow);
    const list = mcpTools.filter((tool) => !q || (tool.name + " " + (tool.description || "")).toLowerCase().includes(q));
    for (const tool of list) {
      const row = el("div", "plugin-item");
      row.append(el("strong", "", tool.name));
      subView.append(row);
    }
  }

  async function openPlugins() {
    setView("plugins");
    subView.replaceChildren(el("p", "sheet-empty", t("loading")));
    const [plugins, github] = await Promise.all([
      api.plugins().catch(() => null),
      api.githubApp().catch(() => null),
    ]);
    pluginsCache = plugins;
    if (github) onGitHubAppUpdated?.(github);
    if (!github && !getGitHubApp()) {
      subView.replaceChildren(el("p", "sheet-empty", t("loadFailed")));
      return;
    }
    renderPluginsList();
  }

  async function openRemote() {
    setView("remote");
    subView.replaceChildren(el("p", "sheet-empty", "正在读取 Worker 部署状态…"));
    try {
      const s = await api.runtimeStatus();
      subView.replaceChildren();
      const card = el("div", "cfg-group");
      const mk = (k, v) => { const r = el("div", "cfg-row"); r.append(el("span", "cfg-row-label", k), el("span", "row-status-muted", v)); return r; };
      card.append(mk("Worker", s.workerName || "openmanus-v2"));
      card.append(mk("状态", s.status === "active" ? "在线" : s.status));
      card.append(mk("Version", s.versionId ? s.versionId.slice(0, 12) : "—"));
      const b = s.bindings || {};
      card.append(mk("MCP", b.mcp ? "在线" : "未绑"));
      card.append(mk("部署凭据", b.deployEnabled ? "已配" : "未配"));
      const refreshBtn = el("button", "secondary-button", "刷新线上部署状态");
      refreshBtn.type = "button";
      refreshBtn.addEventListener("click", openRemote);
      card.append(refreshBtn);
      subView.append(card);
    } catch (error) {
      subView.replaceChildren(el("p", "sheet-empty", "读取失败：" + error.message));
    }
  }

  function open(target = "main") {
    searchEl.value = "";
    backdrop.hidden = false;
    sheet.hidden = false;
    sheet.setAttribute("aria-hidden", "false");
    if (target === "plugins") return openPlugins();
    if (target === "remote") return openRemote();
    if (target === "review") {
      const task = getTask();
      if (onOpenFileViewer && task && api?.diff) {
        close();
        return api.diff(task.taskId, task.repo || getRepo()).then((d) => onOpenFileViewer("", "review", d)).catch(() => openReview());
      }
      return openReview();
    }
    if (target === "files") return openFiles();
    if (target === "terminal") return openTerminal();
    if (target === "preview") return openPreview();
    setView("main");
  }

  backdrop.addEventListener("click", () => { if (!sheet.hidden) close(); });
  closeBtn.addEventListener("click", close);
  backBtn.addEventListener("click", () => {
    if (view === "fileView") return openFiles();
    setView("main");
  });
  bindDragClose(handle, sheet, close);

  searchEl.addEventListener("input", () => {
    if (view === "main") filterMainRows();
    else if (view === "files") renderFilesSublist();
    else if (view === "terminal") renderLogs();
    else if (view === "plugins") renderPluginsList();
  });

  document.querySelector("#tool-row-review").addEventListener("click", openReview);
  document.querySelector("#tool-row-files").addEventListener("click", openFiles);
  document.querySelector("#tool-row-terminal").addEventListener("click", openTerminal);
  document.querySelector("#tool-row-preview").addEventListener("click", openPreview);
  document.querySelector("#tool-row-plugins").addEventListener("click", openPlugins);

  return { open, close, openRepositorySettings };
}
