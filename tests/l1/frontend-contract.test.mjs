import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderIdleProgress, renderProgress, isTerminalStatus, formatElapsedSeconds } from "../../frontend/js/progress.mjs";
import { showDiff } from "../../frontend/js/diff.mjs";
import { renderMarkdown } from "../../frontend/js/markdown.mjs";

function makeEl(tag) {
  const el = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    hidden: false,
    href: "",
    type: "",
    target: "",
    rel: "",
    children: [],
    style: {},
    attributes: {},
    listeners: {},
    setAttribute(k, v) { this.attributes[k] = String(v); },
    removeAttribute(k) { delete this.attributes[k]; if (k === "href") this.href = ""; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    append(...nodes) {
      this.children.push(...nodes.map((n) => (typeof n === "string" ? { tagName: "#TEXT", textContent: n } : n)));
    },
    replaceChildren(...nodes) {
      this.children = [];
      if (nodes.length) this.append(...nodes);
    },
  };
  return el;
}

function makePanelStub() {
  const map = new Map([
    ["#progress-step", makeEl("span")],
    ["#progress-badge", makeEl("span")],
    ["#progress-count", makeEl("small")],
    ["#progress-details", makeEl("div")],
    ["#progress-task-id", makeEl("small")],
    ["#progress-pr", makeEl("a")],
    ["#progress-fill", makeEl("span")],
    [".progress-track", makeEl("div")],
    ["#progress-idle-hint", makeEl("p")],
    ["#progress-error", makeEl("div")],
    ["#progress-list", makeEl("ol")],
    ["#expand-progress", makeEl("button")],
    ["#cancel-task", makeEl("button")],
    ["#task-actions", makeEl("div")],
    ["#show-diff", makeEl("button")],
    ["#approve-task", makeEl("button")],
    ["#approve-cancel", makeEl("button")],
    ["#deploy-task", makeEl("button")],
  ]);
  return {
    hidden: false,
    dataset: {},
    querySelector: (sel) => map.get(sel) || null,
    get: (sel) => map.get(sel),
  };
}

test("index.html renders Antigravity topbar, 1-line progress, 2-tier composer (no fake mic), and context sheet", async () => {
  const html = await readFile(new URL("../../frontend/index.html", import.meta.url), "utf8");
  assert.match(html, /id="nav-back"/);
  assert.match(html, /id="topbar-title-btn"/);
  assert.match(html, /id="progress-panel"[^>]*>/);
  assert.match(html, /id="progress-panel"[^>]*\bhidden\b/);
  assert.match(html, /id="composer"/);
  assert.match(html, /placeholder="任何事都可以提问"/);
  assert.match(html, /id="open-context"/);
  assert.match(html, /id="model-picker"/);
  assert.match(html, /id="approval-mode-btn"/);
  assert.match(html, /id="send"/);
  assert.doesNotMatch(html, /mic|语音|microphone/i);
  assert.match(html, /id="context-sheet"/);
  assert.match(html, /id="file-viewer-dialog"/);
  assert.doesNotMatch(html, /OPENMANUS V2 · TOTAL AGENT|今天要完成什么/);
  assert.match(html, /id="ctx-row-file"/);
  assert.match(html, /id="ctx-row-folder"/);
  assert.match(html, /id="ctx-row-mention"/);
  assert.match(html, /id="ctx-row-actions"/);
  assert.match(html, /id="act-history"/);
  assert.match(html, /id="act-diff"/);
  assert.match(html, /id="act-cancel"/);
  assert.match(html, /id="act-clear"/);
  assert.match(html, /id="diff-dialog"/);
  assert.match(html, /rel="icon"/);
});

test("progress renderer formats elapsed seconds, collapses to 1 row, and expands awaiting/failed states", () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => makeEl(tag) };
  try {
    const panel = makePanelStub();
    renderIdleProgress(panel);
    assert.equal(panel.hidden, true);
    assert.equal(panel.dataset.state, "idle");
    assert.equal(panel.dataset.expanded, "false");
    assert.equal(panel.get("#progress-details").hidden, true);
    assert.equal(panel.get("#cancel-task").hidden, true);

    const now = Date.now();
    renderProgress(panel, {
      taskId: "abcdef1234567890",
      repo: "tianxin1300/openmanus-v2",
      status: "EXECUTING",
      createdAt: new Date(now - 9000).toISOString(),
      steps: [
        { id: "s1", title: "Step 1", status: "completed", source: "model" },
        { id: "s2", title: "Step 2", status: "in_progress", source: "model" },
      ],
    }, false);
    assert.equal(panel.dataset.state, "active");
    assert.equal(panel.dataset.expanded, "false");
    assert.equal(panel.get("#progress-details").hidden, true);
    assert.equal(panel.get("#progress-step").textContent, "Step 2");
    assert.equal(panel.get("#progress-count").textContent, "1/2");
    assert.equal(panel.get("#cancel-task").hidden, false);

    renderProgress(panel, {
      taskId: "abcdef1234567890",
      repo: "tianxin1300/openmanus-v2",
      status: "AWAITING_APPROVAL",
      headSha: "a".repeat(40),
      ci: { status: "completed", conclusion: "success", headSha: "a".repeat(40) },
      createdAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:15.000Z",
      pr: { number: 10, url: "https://github.com/tianxin1300/openmanus-v2/pull/10" },
      steps: [
        { id: "s1", title: "Step 1", status: "completed", source: "model" },
        { id: "server-approval", title: "等待审批", status: "in_progress", source: "server" },
      ],
    }, true);
    assert.equal(panel.dataset.state, "awaiting");
    assert.equal(panel.get("#progress-step").textContent, "等待审批");
    assert.match(panel.get("#progress-task-id").textContent, /已工作 15s/);
    assert.equal(panel.get("#progress-details").hidden, false);
    assert.equal(panel.get("#progress-pr").hidden, false);
    assert.equal(panel.get("#approve-task").hidden, false);
    assert.equal(panel.get("#progress-list").children[1].className, "awaiting");

    renderProgress(panel, {
      taskId: "abcdef1234567890",
      repo: "tianxin1300/openmanus-v2",
      status: "FAILED",
      error: "boom",
      steps: [{ id: "s1", title: "Step 1", status: "in_progress", source: "model" }],
    }, true);
    assert.equal(panel.dataset.state, "failed");
    assert.equal(panel.get("#progress-pr").hidden, true);
    assert.equal(panel.get("#progress-pr").textContent, "");
    assert.equal(panel.get("#progress-pr").href, "");
    assert.equal(panel.get("#progress-error").hidden, false);
    assert.equal(panel.get("#progress-list").children[0].className, "stopped");
    assert.equal(isTerminalStatus("BLOCKED"), true);
    assert.equal(formatElapsedSeconds({ createdAt: "invalid" }), 0);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("markdown renderer creates dark code cards with language headers and blue-grey inline code chips via DOM", () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeEl(tag),
    createTextNode: (txt) => ({ tagName: "#TEXT", textContent: txt }),
  };
  try {
    const root = makeEl("div");
    renderMarkdown(root, "查看 `src/index.mjs` 文件并运行 `npm test`：\n\n```bash\nnpm test\n```");
    assert.equal(root.children.length, 2);
    const p = root.children[0];
    assert.equal(p.tagName, "P");
    const fileBtn = p.children.find((c) => c.className === "inline-file");
    assert.equal(fileBtn.textContent, "src/index.mjs");
    const chip = p.children.find((c) => c.className === "inline-code");
    assert.equal(chip.textContent, "npm test");
    const card = root.children[1];
    assert.equal(card.className, "code-card");
    assert.equal(card.children[0].children[0].textContent, "bash");
    assert.equal(card.children[0].children[1].textContent, "Copy");
    assert.ok(card.children[1].children[0].children.length >= 1);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("diff viewer omits empty removed lines for newly added files and handles empty diff", () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => makeEl(tag) };
  try {
    const content = makeEl("div");
    const summary = makeEl("small");
    let opened = false;
    const dialog = {
      querySelector: (s) => (s === "#diff-content" ? content : s === "#diff-summary" ? summary : null),
      showModal: () => { opened = true; },
    };
    showDiff(dialog, { diff: [{ status: "added", path: "docs/a.md", before: "", after: "# Title\nHello" }] });
    assert.equal(opened, true);
    assert.equal(summary.textContent, "1 个文件变更");
    const spans = content.children[0].children[1].children;
    assert.equal(spans.every((s) => s.className === "diff-added"), true);
    assert.equal(spans.length, 2);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("theme removes assistant bubbles, uses Antigravity #0D0D0F near-black bg with dark-grey code/composer/sheets, unified blue-grey chips, no gradients or shadows", async () => {
  const css = await readFile(new URL("../../frontend/styles/app.css", import.meta.url), "utf8");
  const html = await readFile(new URL("../../frontend/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(css, /#b8f36b|#1e1e1e|#000000|linear-gradient|radial-gradient/i);
  assert.match(css, /--bg:\s*#0d0d0f/i);
  assert.match(css, /--surface:\s*#17171a/i);
  assert.match(css, /--surface-composer:\s*#17171a/i);
  assert.match(css, /--surface-user:\s*#1c1c20/i);
  assert.match(css, /--hairline:\s*#232328/i);
  assert.match(css, /--border:\s*#28282d/i);
  assert.match(css, /--text-row:\s*#c8c8d0/i);
  assert.match(css, /\.msg-body\s*\{[^}]*font-size:\s*16px;[^}]*line-height:\s*1\.68/i);
  assert.match(html, /name="theme-color" content="#0d0d0f"/i);
  assert.match(css, /\.message\.assistant\s*\{[^}]*background:\s*transparent/i);
  assert.match(css, /\.message\.user\s*\{[^}]*background:\s*var\(--surface-user\)/i);
  assert.match(css, /\.inline-code\s*\{[^}]*background:\s*var\(--code-chip-bg\)/i);
  assert.match(css, /\.send-button\s*\{[^}]*background:\s*#f3f3f5/i);
  assert.match(css, /\.progress-panel\[data-state="awaiting"\]\s*\{[^}]*var\(--warn\)/i);
  assert.match(css, /\.progress-panel\[data-state="failed"\]\s*\{[^}]*var\(--danger\)/i);
});

test("progress renderer displays merged state and deploy button only when V2 runtime code changed", () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => makeEl(tag) };
  try {
    const panel = makePanelStub();
    const steps = [
      { id: "s1", title: "Step 1", status: "completed", source: "model" },
      { id: "server-verification", title: "服务端验证", status: "completed", source: "server" },
      { id: "server-pr", title: "创建 Pull Request", status: "completed", source: "server" },
      { id: "server-approval", title: "等待审批", status: "completed", source: "server" },
    ];
    renderProgress(panel, {
      taskId: "abcdef1234567890",
      repo: "tianxin1300/openmanus-v2",
      status: "DELIVERED",
      mergeSha: "a".repeat(40),
      needsDeploy: false,
      diff: [{ path: "docs/hello.md", status: "added" }],
      pr: { number: 19, url: "https://github.com/tianxin1300/openmanus-v2/pull/19", merged: true },
      steps,
    }, true);
    assert.equal(panel.dataset.state, "done");
    assert.equal(panel.get("#progress-badge").textContent, "已合并");
    assert.equal(panel.get("#deploy-task").hidden, true);

    renderProgress(panel, {
      taskId: "abcdef1234567890",
      repo: "tianxin1300/openmanus-v2",
      status: "DELIVERED",
      mergeSha: "b".repeat(40),
      needsDeploy: true,
      diff: [{ path: "src/index.mjs", status: "modified" }],
      pr: { number: 20, url: "https://github.com/tianxin1300/openmanus-v2/pull/20", merged: true },
      steps,
    }, true);
    assert.equal(panel.get("#deploy-task").hidden, false);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("index.html includes Home project list, chat tools sheet, and conversation item sheet without fake inputs", async () => {
  const html = await readFile(new URL("../../frontend/index.html", import.meta.url), "utf8");
  assert.match(html, /id="home-view"/);
  assert.match(html, /id="home-repo-btn"/);
  assert.match(html, /id="home-search-btn"/);
  assert.match(html, /id="home-settings-btn"/);
  assert.match(html, /id="home-refresh-btn"/);
  assert.match(html, /id="home-plugins-row"/);
  assert.match(html, /id="home-remote-row"/);
  assert.match(html, /id="home-plugins-dot"/);
  assert.match(html, /id="home-remote-dot"/);
  assert.match(html, /id="home-composer"/);
  assert.match(html, /id="home-message"/);
  assert.doesNotMatch(html, /id="home-plugins-badge"|id="home-remote-badge"/);
  assert.match(html, /id="project-groups"/);
  assert.match(html, /id="chat-tools-btn"/);
  assert.match(html, /id="tools-sheet"/);
  assert.match(html, /id="tools-search"/);
  assert.match(html, /id="tool-row-review"/);
  assert.match(html, /id="tool-row-files"/);
  assert.match(html, /id="tool-row-terminal"/);
  assert.match(html, /id="tool-row-preview"/);
  assert.match(html, /id="tool-row-plugins"/);
  assert.match(html, /id="item-sheet"/);
  assert.doesNotMatch(html, /terminal-input|command-input/i);
});

test("app.css enforces [hidden] over .pr-link, avoids 100vw overflow, and wraps long tokens", async () => {
  const css = await (await import("node:fs/promises")).readFile(
    new URL("../../frontend/styles/app.css", import.meta.url),
    "utf8"
  );
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.match(css, /\.pr-link\[hidden\]/);
  assert.doesNotMatch(css, /width:\s*100vw/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
});
