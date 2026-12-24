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

export function createToolsSheet({ api, getRepo, getTask, onMentionFile, onOpenFileViewer, onRepositoriesChanged }) {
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
  let connectionsCache = null;
  let logTimer = null;

  const TITLES = {
    main: "工具",
    review: "审查",
    files: "打开文件",
    fileView: "文件",
    terminal: "终端",
    preview: "预览",
    plugins: "插件",
    remote: "遥控",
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

  function connectionLabel(status) {
    if (status === "connected") return "服务端凭据可用";
    if (status === "needs_setup") return "未配置服务端凭据";
    if (status === "error") return "凭据校验失败";
    return "未检测";
  }

  function renderConnectionCard(title, status, rows, action) {
    const card = el("section", "cfg-group connection-card");
    const head = el("div", "cfg-row");
    head.append(el("strong", "cfg-row-label", title), el("span", "row-status-muted", connectionLabel(status)));
    card.append(head);
    for (const [label, value] of rows) {
      const row = el("div", "cfg-row");
      row.append(el("span", "cfg-row-label", label), el("span", "row-status-muted", value || "—"));
      card.append(row);
    }
    const btn = el("button", "secondary-button", "重新检测服务端凭据");
    btn.type = "button";
    btn.addEventListener("click", action);
    card.append(btn);
    return card;
  }

  function renderPluginsList() {
    const data = connectionsCache || {};
    const github = data.github || {};
    const cloudflare = data.cloudflare || {};
    subView.replaceChildren();
    const githubCard = renderConnectionCard("GitHub 服务端凭据", github.status, [
      ["凭据身份 / 检测仓库", [github.account || "未识别账号", github.checkedRepository || "未检测仓库"].join(" · ")],
      ["凭据来源", "Worker 环境绑定 · " + (github.bindingName || "MCP_DISPATCH_TOKEN")],
      ["配置位置", "Cloudflare Dashboard → Workers & Pages → openmanus-v2 → Settings → Variables and Secrets"],
      ["仓库角色", github.repositoryPermission?.push || github.repositoryPermission?.admin ? (github.writePermissionVerification === "verified" ? "Push/Admin · 写入已实测" : "Push/Admin · 写入未探测") : github.checkedRepository ? "无写权限" : "未验证"],
    ], refreshConnections);
    const repoTitle = el("p", "cfg-section-title", "服务端凭据可访问的仓库范围");
    githubCard.append(repoTitle);
    const query = searchEl.value.trim().toLowerCase();
    const repos = Array.isArray(github.repositories) ? github.repositories : [];
    for (const repo of repos.filter((item) => !query || item.toLowerCase().includes(query))) {
      const row = el("div", "cfg-row");
      row.append(el("span", "cfg-row-label", repo));
      const remove = el("button", "code-copy-btn", "移除");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        remove.disabled = true;
        try {
          connectionsCache = await api.removeRepository(repo).then(async (result) => { onRepositoriesChanged?.(result.allowedRepos || []); return api.connections(); });
          renderPluginsList();
        } catch (error) {
          remove.disabled = false;
          subView.prepend(el("p", "sheet-empty", "移除仓库范围失败：" + error.message));
        }
      });
      row.append(remove);
      githubCard.append(row);
    }
    const addRow = el("div", "cfg-row connection-add-row");
    const repoInput = el("input", "sheet-search");
    repoInput.type = "text";
    repoInput.placeholder = "tianxin1300/repository";
    repoInput.autocomplete = "off";
    repoInput.setAttribute("aria-label", "GitHub 仓库");
    const addBtn = el("button", "secondary-button", "添加仓库");
    addBtn.type = "button";
    addBtn.addEventListener("click", async () => {
      const value = repoInput.value.trim();
      addBtn.disabled = true;
      try {
        const result = await api.addRepository(value);
        onRepositoriesChanged?.(result.allowedRepos || []);
        connectionsCache = await api.connections();
        renderPluginsList();
      } catch (error) {
        addBtn.disabled = false;
        subView.prepend(el("p", "sheet-empty", "添加仓库范围失败：" + error.message));
      }
    });
    addRow.append(repoInput, addBtn);
    githubCard.append(addRow);
    githubCard.append(el("p", "sheet-meta-note", "这是服务端预置凭据的实时可用性与仓库权限回读，不代表用户完成了 GitHub App 安装授权。账号来自该服务端令牌身份；仓库范围是本应用保存的允许列表。"));
    subView.append(githubCard);

    const cfRows = [
      ["Worker / 版本", (cloudflare.workerName || "openmanus-v2") + " · " + (cloudflare.versionId || "未读取")],
      ["凭据来源", "Worker 环境绑定 · " + (cloudflare.bindingName || "CLOUDFLARE_API_TOKEN")],
      ["配置位置", "Cloudflare Dashboard → Workers & Pages → openmanus-v2 → Settings → Variables and Secrets"],
      ["部署权限探针", cloudflare.deploymentWriteVerification === "verified" ? "已实测" : cloudflare.status === "connected" ? "记录可读 · 写入未探测" : "未验证"],
      ["最近部署", cloudflare.deployment?.createdOn || "未读取"],
    ];
    const cfCard = renderConnectionCard("Cloudflare 服务端凭据", cloudflare.status, cfRows, refreshConnections);
    if (cloudflare.error) cfCard.append(el("p", "sheet-empty", "检测结果：" + cloudflare.error));
    cfCard.append(el("p", "sheet-meta-note", "当前仅回读服务端 API Token 是否可读取部署记录；不代表用户创建或授权了 Token，也未验证部署写入权限。更换凭据需由管理员在上述 Worker 绑定位置操作。"));
    subView.append(cfCard);
  }

  async function refreshConnections() {
    subView.replaceChildren(el("p", "sheet-empty", "正在检测 GitHub 与 Cloudflare 服务端凭据…"));
    try {
      connectionsCache = await api.testConnections();
      renderPluginsList();
    } catch (error) {
      subView.replaceChildren(el("p", "sheet-empty", "服务端凭据检测失败：" + error.message));
    }
  }

  async function openPlugins() {
    setView("plugins");
    subView.replaceChildren(el("p", "sheet-empty", "正在读取 GitHub 与 Cloudflare 服务端凭据状态…"));
    try {
      connectionsCache = await api.connections();
      renderPluginsList();
    } catch (error) {
      subView.replaceChildren(el("p", "sheet-empty", "服务端凭据状态读取失败：" + error.message));
    }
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

  return { open, close };
}