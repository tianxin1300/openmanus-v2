import { createFileBadge, createIcon } from "./icons.mjs";
import { computeDiffRows, buildDiffChunks, countRowStats, splitFilePath, splitLines } from "./diff-core.mjs";
import { appendHighlightedLine } from "./syntax.mjs";
import { renderFileViewerMenu } from "./file-viewer-menu.mjs";
import { renderMarkdown } from "./markdown.mjs";
import { t } from "./i18n.mjs";
const isMdPath = (p) => /\.md$/i.test(String(p || ""));
const VIRTUAL_THRESHOLD = 260;
const ROW_HEIGHT = 22;
function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}
export function createFileViewer({ api, getRepo, getTask }) {
  const dialog = document.querySelector("#file-viewer-dialog");
  const tabsEl = document.querySelector("#fv-tabs");
  const crumbEl = document.querySelector("#fv-breadcrumb");
  const modeBar = document.querySelector("#fv-mode-bar");
  const backBtn = document.querySelector("#fv-back");
  const refreshBtn = document.querySelector("#fv-refresh");
  const menuBtn = document.querySelector("#fv-menu-btn");
  const menuEl = document.querySelector("#fv-menu");
  const searchBar = document.querySelector("#fv-search-bar");
  const searchInput = document.querySelector("#fv-search-input");
  const searchCount = document.querySelector("#fv-search-count");
  const searchPrev = document.querySelector("#fv-search-prev");
  const searchNext = document.querySelector("#fv-search-next");
  const searchClose = document.querySelector("#fv-search-close");
  const bodyEl = document.querySelector("#fv-body");
  const noticeEl = el("div", "fv-notice");
  noticeEl.hidden = true;
  if (bodyEl?.parentElement) bodyEl.parentElement.insertBefore(noticeEl, bodyEl);
  let noticeTimer = null;
  function showNotice(message) {
    clearTimeout(noticeTimer);
    noticeEl.replaceChildren(el("span", "", message));
    noticeEl.hidden = false;
    noticeTimer = setTimeout(() => { noticeEl.hidden = true; }, 2600);
  }
  function showCopyFallback(value, message) {
    clearTimeout(noticeTimer);
    const input = el("input", "fv-copy-input");
    input.type = "text";
    input.readOnly = true;
    input.value = value;
    input.setAttribute("aria-label", t("fvCopyPath"));
    noticeEl.replaceChildren(el("span", "", message), input);
    noticeEl.hidden = false;
    setTimeout(() => { input.focus(); input.select(); input.setSelectionRange(0, value.length); }, 20);
  }
  let diffFiles = [];
  let diffMeta = { branch: "main", headSha: "", pinned: false };
  let mdView = "render"; // "render" | "source"
  const activeRef = () => diffMeta.pinned ? (diffMeta.headSha || diffMeta.branch || "main") : (getTask?.()?.headSha || getTask?.()?.branch || diffMeta.headSha || diffMeta.branch || "main");
  const cacheKey = (p) => activeRef() + ":" + p;
  let tabs = []; // [{ id, kind: "review"|"file", path, label }]
  let activeTabId = "review";
  let viewMode = "diff"; // "diff" | "full"
  let ignoreWhitespace = false;
  let collapseAll = false;
  let expandAll = false;
  let expandMapByPath = new Map();
  let fullCache = new Map(); // path -> { content, totalBytes, totalChars, truncated, nextOffset, branch, loading }
  let menuOpen = false;
  let searchOpen = false;
  let searchQuery = "";
  let searchMatches = [];
  let searchIdx = 0;
  function activeTab() {
    return tabs.find((t) => t.id === activeTabId) || tabs[0];
  }
  function fileEntryFor(path) {
    return diffFiles.find((f) => f.path === path) || null;
  }
  function ensureExpandMap(path) {
    if (!expandMapByPath.has(path)) expandMapByPath.set(path, new Map());
    return expandMapByPath.get(path);
  }
  function renderTabs() {
    tabsEl.replaceChildren();
    for (const tab of tabs) {
      const wrap = el("div", "fv-tab" + (tab.id === activeTabId ? " active" : ""));
      const btn = el("button", "fv-tab-btn");
      btn.type = "button";
      if (tab.kind === "file") btn.append(createFileBadge(tab.path));
      btn.append(el("span", "fv-tab-label", tab.label));
      btn.addEventListener("click", () => {
        activeTabId = tab.id;
        searchMatches = [];
        searchIdx = 0;
        renderAll();
      });
      wrap.append(btn);
      if (tab.kind === "file") {
        const closeBtn = el("button", "fv-tab-close");
        closeBtn.type = "button";
        closeBtn.setAttribute("aria-label", "关闭标签");
        closeBtn.append(createIcon("close", 12));
        closeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          tabs = tabs.filter((t) => t.id !== tab.id);
          if (activeTabId === tab.id) activeTabId = tabs[tabs.length - 1]?.id || "review";
          renderAll();
        });
        wrap.append(closeBtn);
      }
      tabsEl.append(wrap);
    }
    const addBtn = el("button", "fv-tab-add");
    addBtn.type = "button";
    addBtn.setAttribute("aria-label", "打开文件");
    addBtn.append(createIcon("plus", 14));
    addBtn.addEventListener("click", openFilePicker);
    tabsEl.append(addBtn);
  }
  function renderHeader() {
    const tab = activeTab();
    crumbEl.replaceChildren();
    if (!tab || tab.kind === "review") {
      crumbEl.append(el("span", "fv-crumb-name", "评论/审查"));
      if (diffFiles.length) crumbEl.append(el("span", "fv-crumb-dir", diffFiles.length + " 个文件"));
      modeBar.hidden = true;
      return;
    }
    const { dir, name } = splitFilePath(tab.path);
    if (dir) crumbEl.append(el("span", "fv-crumb-dir", dir + " / "));
    crumbEl.append(el("span", "fv-crumb-name", name));
    const hasDiff = Boolean(fileEntryFor(tab.path));
    modeBar.hidden = false;
    modeBar.replaceChildren();
    const modes = isMdPath(tab.path) ? [["diff", "Diff"], ["render", t("previewRendered")], ["full", t("previewSource")]] : [["diff", "Diff"], ["full", "全文"]];
    for (const [m, label] of modes) {
      const active = m === "render" ? (viewMode === "full" && mdView === "render") : (m === "full" ? (viewMode === "full" && (!isMdPath(tab.path) || mdView === "source")) : viewMode === m);
      const btn = el("button", "fv-mode-btn" + (active ? " active" : ""), label);
      btn.type = "button"; btn.disabled = m === "diff" && !hasDiff;
      btn.addEventListener("click", () => { if (m === "render") { viewMode = "full"; mdView = "render"; } else if (m === "full") { viewMode = "full"; mdView = "source"; } else viewMode = m; renderAll(); });
      modeBar.append(btn);
    }
  }
  function renderCodeRow(row, filePath, matchFlag) {
    const line = el("div", "fv-line fv-line-" + row.kind + (matchFlag ? " fv-match" : ""));
    const oldN = el("span", "fv-ln", row.oldLine ?? "");
    const newN = el("span", "fv-ln", row.newLine ?? "");
    const sig = el("span", "fv-sig", row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ");
    const code = el("span", "fv-code");
    appendHighlightedLine(code, row.text, filePath);
    line.append(oldN, newN, sig, code);
    return line;
  }
  function collectMatches(lines) {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const hits = [];
    lines.forEach((l, idx) => {
      if (String(l).toLowerCase().includes(q)) hits.push(idx);
    });
    return hits;
  }
  function updateSearchCounter() {
    if (!searchQuery.trim()) { searchCount.textContent = ""; return; }
    searchCount.textContent = searchMatches.length ? (searchIdx + 1) + "/" + searchMatches.length : "0/0";
  }
  function renderDiffSection(file, standalone = false) {
    const sec = el("section", "fv-diff-sec");
    const rows = computeDiffRows(file.before, file.after, { ignoreWhitespace });
    const stats = countRowStats(rows);
    const expandMap = ensureExpandMap(file.path);
    const q = searchQuery.trim().toLowerCase();
    if (!standalone) {
      const head = el("button", "fv-sec-head");
      head.type = "button";
      head.append(createFileBadge(file.path), el("span", "fv-sec-path", file.path));
      const right = el("span", "fv-sec-stats");
      right.append(el("span", "stat-add", "+" + stats.additions), el("span", "stat-del", "-" + stats.deletions));
      head.append(right);
      head.addEventListener("click", () => openFileTab(file.path, "diff"));
      sec.append(head);
    }
    const codeWrap = el("div", "fv-code-wrap");
    if (!rows.length) {
      codeWrap.append(el("p", "fv-empty", "无内容差异"));
      sec.append(codeWrap);
      return sec;
    }
    const chunks = buildDiffChunks(rows, {
      contextLines: 3,
      expandMap,
      collapseAll,
      expandAll: expandAll || Boolean(q),
    });
    const allTexts = [];
    for (const chunk of chunks) {
      if (chunk.type === "fold") {
        const foldBtn = el("button", "fv-fold-btn");
        foldBtn.type = "button";
        foldBtn.append(createIcon("chevronDown", 13), el("span", "", "展开更多行（" + chunk.hiddenCount + "）"));
        foldBtn.addEventListener("click", () => {
          expandMap.set(chunk.id, (expandMap.get(chunk.id) || 0) + 10);
          renderBody();
        });
        codeWrap.append(foldBtn);
      } else {
        for (const r of chunk.rows) {
          const isMatch = Boolean(q && String(r.text).toLowerCase().includes(q));
          if (isMatch) allTexts.push(codeWrap.children.length);
          codeWrap.append(renderCodeRow(r, file.path, isMatch));
        }
      }
    }
    if (standalone) {
      searchMatches = allTexts;
      updateSearchCounter();
    }
    sec.append(codeWrap);
    return sec;
  }
  function renderFullText(path) {
    const entry = fullCache.get(cacheKey(path));
    if (!entry) {
      bodyEl.replaceChildren(el("p", "fv-empty", "加载中…"));
      loadFullFile(path, { reset: true });
      return;
    }
    if (entry.loading && !entry.content) {
      bodyEl.replaceChildren(el("p", "fv-empty", "加载中…"));
      return;
    }
    if (entry.error) {
      bodyEl.replaceChildren(el("p", "fv-empty", "读取失败：" + entry.error));
      return;
    }
    const lines = splitLines(entry.content);
    const q = searchQuery.trim().toLowerCase();
    searchMatches = collectMatches(lines);
    updateSearchCounter();
    const wrap = el("div", "fv-full-wrap");
    if (entry.truncated) {
      const notice = el("div", "fv-trunc-banner");
      notice.append(el("span", "", "已分片加载 " + entry.content.length + " / " + entry.totalChars + " 字符（文件已截断）"));
      const moreBtn = el("button", "fv-inline-btn", entry.loading ? "加载中…" : "加载更多");
      moreBtn.type = "button";
      moreBtn.disabled = Boolean(entry.loading);
      moreBtn.addEventListener("click", () => loadFullFile(path, { reset: false }));
      notice.append(moreBtn);
      wrap.append(notice);
    }
    if (isMdPath(path) && mdView === "render") {
      const mdBox = el("div", "fv-md-view");
      renderMarkdown(mdBox, entry.content, { repo: getRepo() || getTask()?.repo || "" });
      wrap.append(mdBox);
      bodyEl.replaceChildren(wrap);
      return;
    }
    if (lines.length > VIRTUAL_THRESHOLD && !q) {
      const scroller = el("div", "fv-virtual-scroller");
      const spacer = el("div", "fv-virtual-spacer");
      spacer.style.height = (lines.length * ROW_HEIGHT) + "px";
      const sliceEl = el("div", "fv-virtual-slice");
      spacer.append(sliceEl);
      scroller.append(spacer);
      const paintSlice = () => {
        const scrollTop = scroller.scrollTop || 0;
        const viewH = scroller.clientHeight || 560;
        const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 10);
        const end = Math.min(lines.length, Math.ceil((scrollTop + viewH) / ROW_HEIGHT) + 15);
        sliceEl.style.transform = "translateY(" + (start * ROW_HEIGHT) + "px)";
        sliceEl.replaceChildren();
        for (let i = start; i < end; i++) {
          sliceEl.append(renderCodeRow({ kind: "ctx", oldLine: null, newLine: i + 1, text: lines[i] }, path, false));
        }
      };
      scroller.addEventListener("scroll", paintSlice);
      wrap.append(scroller);
      bodyEl.replaceChildren(wrap);
      paintSlice();
      return;
    }
    const codeWrap = el("div", "fv-code-wrap");
    lines.forEach((text, i) => {
      const hit = Boolean(q && text.toLowerCase().includes(q));
      codeWrap.append(renderCodeRow({ kind: "ctx", oldLine: null, newLine: i + 1, text }, path, hit));
    });
    wrap.append(codeWrap);
    bodyEl.replaceChildren(wrap);
  }
  async function loadFullFile(path, { reset = false } = {}) {
    const repo = getRepo() || getTask()?.repo || "", ref = activeRef(), key = ref + ":" + path;
    const existing = fullCache.get(key), offset = reset ? 0 : (existing?.nextOffset || 0);
    const fb = fileEntryFor(path), fbText = typeof fb?.after === "string" ? fb.after : (fb?.before || "");
    if (!repo) { fullCache.set(key, { content: fbText, totalChars: fbText.length, totalBytes: fbText.length, truncated: false, nextOffset: null, branch: ref, loading: false }); renderBody(); return; }
    fullCache.set(key, { ...(existing || {}), content: reset ? "" : (existing?.content || ""), loading: true, error: null });
    try {
      const data = await api.repoFile(repo, path, { ref, offset, limit: 64000 });
      const content = (reset ? "" : (fullCache.get(key)?.content || "")) + (data.content || "");
      fullCache.set(key, { content, totalBytes: data.totalBytes || content.length, totalChars: data.totalChars || content.length, truncated: Boolean(data.truncated), nextOffset: data.nextOffset ?? null, branch: data.branch || ref, loading: false });
    } catch (error) {
      fullCache.set(key, fb && typeof fb.after === "string" ? { content: fb.after, totalBytes: fb.after.length, totalChars: fb.after.length, truncated: false, nextOffset: null, branch: ref, loading: false } : { content: "", error: error.message, loading: false });
    }
    if (activeTab()?.path === path && viewMode === "full") renderBody();
  }
  async function openFilePicker() {
    const picker = el("div", "fv-picker");
    picker.append(el("div", "fv-picker-head", "打开文件"));
    const search = el("input", "sheet-search");
    search.type = "search";
    search.placeholder = "搜索";
    const list = el("div", "fv-picker-list");
    picker.append(search, list);
    bodyEl.replaceChildren(picker);
    let files = diffFiles.map((f) => ({ path: f.path, inDiff: true }));
    const repo = getRepo() || getTask()?.repo || "";
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren();
      const shown = files.filter((f) => !q || f.path.toLowerCase().includes(q)).slice(0, 120);
      for (const f of shown) {
        const row = el("button", "fv-picker-row");
        row.type = "button";
        row.append(createFileBadge(f.path), el("span", "fv-picker-path", f.path));
        if (f.inDiff) row.append(el("span", "row-status-muted", "改动"));
        row.addEventListener("click", () => openFileTab(f.path, f.inDiff ? "diff" : "full"));
        list.append(row);
      }
    };
    search.addEventListener("input", draw);
    draw();
    if (repo && api?.repoFiles) {
      try {
        const res = await api.repoFiles(repo);
        const seen = new Set(files.map((f) => f.path));
        for (const f of res.files || []) {
          if (!seen.has(f.path)) { seen.add(f.path); files.push({ path: f.path, inDiff: false }); }
        }
        draw();
      } catch {}
    }
  }
  function renderBody() {
    const tab = activeTab();
    if (!tab) return;
    if (tab.kind === "review") {
      bodyEl.replaceChildren();
      if (!diffFiles.length) {
        bodyEl.append(el("p", "fv-empty", "暂无变更"));
        return;
      }
      for (const file of diffFiles) bodyEl.append(renderDiffSection(file, false));
      return;
    }
    const diffItem = fileEntryFor(tab.path);
    if (viewMode === "diff" && diffItem) {
      bodyEl.replaceChildren(renderDiffSection(diffItem, true));
      return;
    }
    renderFullText(tab.path);
  }
  function renderMenu() {
    const tab = activeTab();
    const path = tab?.kind === "file" ? tab.path : "";
    renderFileViewerMenu({
      menuEl, menuOpen, path,
      fileEntry: path ? fileEntryFor(path) : null,
      cachedContent: path ? (fullCache.get(cacheKey(path))?.content || fullCache.get(path)?.content || "") : "",
      searchOpen, ignoreWhitespace, collapseAll,
      onClose: () => { menuOpen = false; menuEl.hidden = true; },
      onNotice: showNotice,
      onCopyFallback: showCopyFallback,
      onToggleSearch: () => {
        searchOpen = !searchOpen;
        searchBar.hidden = !searchOpen;
        if (searchOpen) setTimeout(() => searchInput.focus(), 20);
        else { searchQuery = ""; searchInput.value = ""; renderBody(); }
      },
      onToggleWhitespace: () => { ignoreWhitespace = !ignoreWhitespace; renderBody(); },
      onToggleCollapseAll: () => {
        if (collapseAll) { collapseAll = false; expandAll = true; }
        else { collapseAll = true; expandAll = false; expandMapByPath.clear(); }
        renderBody();
      },
    });
  }
  function renderAll() {
    renderTabs();
    renderHeader();
    renderMenu();
    renderBody();
  }
  function openFileTab(path, preferredMode) {
    const id = "file:" + path;
    if (!tabs.some((t) => t.id === id)) {
      tabs.push({ id, kind: "file", path, label: splitFilePath(path).name || path });
    }
    activeTabId = id;
    if (isMdPath(path)) mdView = "render";
    viewMode = preferredMode || (fileEntryFor(path) ? "diff" : "full");
    renderAll();
    if (!dialog.open && dialog.showModal) dialog.showModal();
  }
  function openReview(data, { focusPath = "", mode = "diff", openMenu = false } = {}) {
    diffFiles = Array.isArray(data?.diff) ? data.diff : [];
    diffMeta = { branch: data?.branch || "main", headSha: data?.headSha || "", pinned: Boolean(data?.headSha || (data?.branch && data.branch !== "main")) };
    if (!tabs.some((t) => t.id === "review")) {
      tabs = [{ id: "review", kind: "review", path: "", label: "评论/审查" }];
    }
    if (focusPath) {
      openFileTab(focusPath, mode);
    } else {
      activeTabId = "review";
      renderAll();
      if (!dialog.open && dialog.showModal) dialog.showModal();
    }
    if (openMenu) {
      menuOpen = true;
      renderMenu();
    }
  }
  function jumpToMatch(delta) {
    if (!searchMatches.length) return;
    searchIdx = (searchIdx + delta + searchMatches.length) % searchMatches.length;
    updateSearchCounter();
    const els = bodyEl.querySelectorAll(".fv-match");
    const target = els[searchIdx];
    target?.scrollIntoView?.({ block: "center" });
  }
  backBtn.addEventListener("click", () => { menuOpen = false; dialog.close?.(); });
  menuBtn.addEventListener("click", () => { menuOpen = !menuOpen; renderMenu(); });
  refreshBtn.addEventListener("click", async () => {
    const tab = activeTab();
    if (tab?.kind === "file" && viewMode === "full") {
      await loadFullFile(tab.path, { reset: true });
      return;
    }
    const task = getTask();
    if (task && api?.diff) {
      try {
        const fresh = await api.diff(task.taskId, task.repo || getRepo());
        diffFiles = Array.isArray(fresh?.diff) ? fresh.diff : diffFiles;
        diffMeta = { branch: fresh?.branch || diffMeta.branch, headSha: fresh?.headSha || diffMeta.headSha, pinned: Boolean(fresh?.headSha || (fresh?.branch && fresh.branch !== "main") || diffMeta.pinned) };
      } catch {}
    }
    renderBody();
  });
  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    searchIdx = 0;
    renderBody();
  });
  searchPrev.addEventListener("click", () => jumpToMatch(-1));
  searchNext.addEventListener("click", () => jumpToMatch(1));
  searchClose.addEventListener("click", () => {
    searchOpen = false;
    searchBar.hidden = true;
    searchQuery = "";
    searchInput.value = "";
    renderBody();
  });
  dialog.addEventListener("click", (e) => {
    if (menuOpen && !e.target.closest("#fv-menu") && !e.target.closest("#fv-menu-btn")) {
      menuOpen = false;
      renderMenu();
    }
  });
  return { openReview, openFileTab, close: () => dialog.close?.() };
}
