import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderIdleProgress, renderProgress, isTerminalStatus } from "../../frontend/js/progress.mjs";
import { showDiff } from "../../frontend/js/diff.mjs";

function makeEl(tag = "div") {
  const attrs = new Map();
  const children = [];
  return {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    hidden: false,
    dataset: {},
    style: {},
    children,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => attrs.delete(k),
    append: (...nodes) => children.push(...nodes),
    replaceChildren: (...nodes) => { children.length = 0; children.push(...nodes); },
  };
}

function makePanelStub() {
  const map = new Map([
    ["#progress-step", makeEl("span")],
    ["#progress-badge", makeEl("span")],
    ["#progress-count", makeEl("small")],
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

test("index.html renders visible progress panel, composer, controls, and inline favicon", async () => {
  const html = await readFile(new URL("../../frontend/index.html", import.meta.url), "utf8");
  assert.match(html, /id="progress-panel"[^>]*>/);
  assert.doesNotMatch(html, /id="progress-panel"[^>]*\bhidden\b/);
  assert.match(html, /id="composer"/);
  assert.match(html, /id="message"/);
  assert.match(html, /id="send"/);
  assert.match(html, /id="expand-progress"/);
  assert.match(html, /id="cancel-task"/);
  assert.match(html, /id="show-diff"/);
  assert.match(html, /id="approve-task"/);
  assert.match(html, /id="deploy-task"/);
  assert.match(html, /id="diff-dialog"/);
  assert.match(html, /rel="icon"/);
});

test("progress renderer displays idle state, active cancel, awaiting approval PR link, and terminal failure without spinning", () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => makeEl(tag) };
  try {
    const panel = makePanelStub();
    renderIdleProgress(panel);
    assert.equal(panel.hidden, false);
    assert.equal(panel.dataset.state, "idle");
    assert.equal(panel.get("#progress-idle-hint").hidden, false);
    assert.equal(panel.get("#cancel-task").hidden, true);
    assert.equal(panel.get("#task-actions").hidden, true);

    renderProgress(panel, {
      taskId: "abcdef1234567890",
      repo: "tianxin1300/openmanus-v2",
      status: "EXECUTING",
      steps: [
        { id: "s1", title: "Step 1", status: "completed", source: "model" },
        { id: "s2", title: "Step 2", status: "in_progress", source: "model" },
      ],
    }, true);
    assert.equal(panel.dataset.state, "active");
    assert.equal(panel.get("#progress-fill").style.width, "50%");
    assert.equal(panel.get("#cancel-task").hidden, false);
    assert.equal(panel.get("#progress-list").hidden, false);
    assert.equal(panel.get("#task-actions").hidden, true);

    renderProgress(panel, {
      taskId: "abcdef1234567890",
      repo: "tianxin1300/openmanus-v2",
      status: "AWAITING_APPROVAL",
      pr: { number: 10, url: "https://github.com/tianxin1300/openmanus-v2/pull/10" },
      steps: [
        { id: "s1", title: "Step 1", status: "completed", source: "model" },
        { id: "server-approval", title: "等待审批", status: "in_progress", source: "server" },
      ],
    }, true);
    assert.equal(panel.dataset.state, "awaiting");
    assert.equal(panel.get("#progress-pr").hidden, false);
    assert.equal(panel.get("#progress-pr").textContent, "PR #10");
    assert.equal(panel.get("#cancel-task").hidden, true);
    assert.equal(panel.get("#task-actions").hidden, false);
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
    assert.equal(panel.get("#progress-error").hidden, false);
    assert.equal(panel.get("#progress-list").children[0].className, "stopped");
    assert.equal(isTerminalStatus("BLOCKED"), true);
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

    showDiff(dialog, { diff: [] });
    assert.equal(summary.textContent, "0 个文件变更");
    assert.match(content.children[0].textContent, /暂无/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("theme uses pure black background, grey bubbles and send button, and removes neon lime blocks", async () => {
  const css = await readFile(new URL("../../frontend/styles/app.css", import.meta.url), "utf8");
  const html = await readFile(new URL("../../frontend/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(css, /#b8f36b/i);
  assert.doesNotMatch(html, /b8f36b/i);
  assert.match(css, /--bg:\s*#000000/i);
  assert.match(html, /name="theme-color" content="#000000"/i);
  assert.match(css, /\.send-button\s*\{[^}]*background:\s*#2f2f2f/i);
  assert.match(css, /\.bubble\.user\s*\{[^}]*background:\s*var\(--surface-user\)/i);
});

test("progress renderer displays merged 4/4 state and shows deploy button only when V2 runtime code changed", () => {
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
    assert.equal(panel.get("#progress-count").textContent, "4 / 4 · 100%");
    assert.equal(panel.get("#approve-task").hidden, true);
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
    assert.equal(panel.get("#progress-badge").textContent, "已合并");
    assert.equal(panel.get("#deploy-task").hidden, false);
  } finally {
    globalThis.document = prevDoc;
  }
});
