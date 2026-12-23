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

export function createToolsSheet({ api, getRepo, getTask, onMentionFile }) {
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

  const TITLES = {
    main: "工作区工具",
    review: "审查（当前任务 Diff）",
    files: "打开文件",
    fileView: "文件内容",
    terminal: "终端（执行与验证日志）",
    preview: "预览",
    plugins: "插件（MCP 工具）",
    remote: "遥控（Worker 部署状态）",
  };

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
      btn.append(
        el("span", "subitem-title", file.path),
        el("small", "", file.size ? Math.max(1, Math.round(file.size / 1024)) + " KB" : "")
      );
      btn.addEventListener("click", () => openSingleFile(file.path));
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
      box.append(el("p", "sheet-empty", "暂无执行与验证日志。"));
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
      subView.replaceChildren(el("p", "sheet-empty", "当前未选中任务，请先启动或打开一个任务查看实时日志。"));
      return;
    }
    const fetchLogs = async () => {
      try {
        const data = await api.logs(task.taskId, task.repo || getRepo());
        logsCache = Array.isArray(data.logs) ? data.logs : [];
        if (view === "terminal") renderLogs();
      } catch (error) {
        if (view === "terminal") subView.replaceChildren(el("p", "sheet-empty", "日志读取失败：" + error.message));
      }
    };
    subView.replaceChildren(el("p", "sheet-empty", "正在读取执行与验证日志…"));
    await fetchLogs();
    logTimer = setInterval(fetchLogs, 2500);
  }

  async function openPreview() {
    setView("preview");
    subView.replaceChildren(el("p", "sheet-empty", "正在加载预览信息…"));
    const task = getTask();
    const runtime = await api.runtimeStatus().catch(() => null);
    subView.replaceChildren();
    if (task?.pr?.url || task?.prUrl) {
      const card = el("div", "preview-card");
      card.append(el("strong", "", task.pr?.number ? "Pull Request #" + task.pr.number : "Pull Request"));
      card.append(el("small", "", "状态：" + (task.status || "") + (task.headSha ? " · SHA " + task.headSha.slice(0, 8) : "")));
      const a = el("a", "primary-button preview-link", "在 GitHub 打开 PR 预览");
      a.href = task.pr?.url || task.prUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      card.append(a);
      subView.append(card);
    }
    if (runtime) {
      const site = el("div", "preview-card");
      site.append(el("strong", "", "线上 Worker：" + (runtime.workerName || "openmanus-v2")));
      site.append(el("small", "", "当前 Version ID：" + (runtime.versionId || "未获取")));
      const link = el("a", "secondary-button preview-link", "打开线上站点");
      link.href = location.origin + "/";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      site.append(link);
      subView.append(site);
    }
  }

  function renderPluginsList() {
    const q = searchEl.value.trim().toLowerCase();
    const mcp = pluginsCache?.mcp || { service: "my-github-mcp", connected: false, tools: [] };
    subView.replaceChildren();
    const statusCard = el("div", "preview-card");
    statusCard.append(el("strong", "", "MCP 服务：" + mcp.service));
    statusCard.append(el("small", "", mcp.connected ? "连接状态：已连接（共 " + mcp.tools.length + " 个工具）" : "连接状态：异常（" + (mcp.error || "未知") + "）"));
    subView.append(statusCard);
    const list = (mcp.tools || []).filter((t) => !q || (t.name + " " + t.description).toLowerCase().includes(q));
    for (const t of list) {
      const row = el("div", "plugin-item");
      row.append(el("strong", "", t.name), el("small", "", t.description || "MCP Tool"));
      subView.append(row);
    }
  }

  async function openPlugins() {
    setView("plugins");
    subView.replaceChildren(el("p", "sheet-empty", "正在查询 MCP 工具清单…"));
    try {
      pluginsCache = await api.plugins();
      renderPluginsList();
    } catch (error) {
      subView.replaceChildren(el("p", "sheet-empty", "MCP 工具读取失败：" + error.message));
    }
  }

  async function openRemote() {
    setView("remote");
    subView.replaceChildren(el("p", "sheet-empty", "正在读取 Worker 部署状态…"));
    try {
      const s = await api.runtimeStatus();
      subView.replaceChildren();
      const card = el("div", "preview-card");
      card.append(el("strong", "", "Worker：" + s.workerName));
      card.append(el("small", "", "部署状态：" + (s.status === "active" ? "运行中" : s.status)));
      card.append(el("small", "", "Version ID：" + (s.versionId || "未返回")));
      if (s.deployedAt) card.append(el("small", "", "部署时间：" + new Date(s.deployedAt).toLocaleString()));
      card.append(el("small", "", "数据来源：" + (s.source || "runtime")));
      const b = s.bindings || {};
      card.append(el("small", "", "绑定状态：MCP=" + (b.mcp ? "✓" : "×") + " DO=" + (b.tasksDo && b.auditDo ? "✓" : "×") + " 自动发布凭据=" + (b.deployEnabled ? "✓" : "未配置")));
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
    if (target === "review") return openReview();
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

  return { open, close };
}
