import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderMarkdown } from "../../frontend/js/markdown.mjs";
import { classifyBacktickToken, inferPrStatus } from "../../frontend/js/inline-tokens.mjs";

function makeEl(tag) {
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    title: "",
    href: "",
    target: "",
    rel: "",
    type: "",
    dataset: {},
    attrs: {},
    children: [],
    classList: {
      add: (c) => { el.className = (el.className + " " + c).trim(); },
      remove: (c) => { el.className = el.className.split(/\s+/).filter((x) => x !== c).join(" "); },
    },
    setAttribute: (k, v) => { el.attrs[k] = v; },
    append: (...nodes) => { el.children.push(...nodes); },
    replaceChildren: (...nodes) => { el.children = [...nodes]; },
    addEventListener: (ev, fn) => { listeners.set(ev, fn); },
    click: () => { const fn = listeners.get("click"); if (fn) fn(); },
  };
  return el;
}

function walk(node, out = []) {
  out.push(node);
  for (const c of node.children || []) walk(c, out);
  return out;
}

test("inline tokens classify files (including docs/*.md), repos, branches, SHAs, PRs, and commands", () => {
  const ctx = {
    knownRepos: ["tianxin1300/openmanus-v2"],
    repo: "tianxin1300/openmanus-v2",
    prStatuses: { 24: "awaiting", 23: "merged", 22: "closed" },
  };
  assert.equal(classifyBacktickToken("src/orchestrator/runner.mjs", ctx).kind, "file");
  assert.equal(classifyBacktickToken("docs/verify-antigravity.md", ctx).kind, "file");
  assert.equal(classifyBacktickToken("tianxin1300/openmanus-v2", ctx).kind, "repo");
  assert.equal(classifyBacktickToken("feat/file-viewer-settings-slim-ui", ctx).kind, "branch");
  assert.equal(classifyBacktickToken("docs/update-readme", ctx).kind, "branch");
  assert.equal(classifyBacktickToken("ec9c304a", ctx).kind, "sha");
  assert.equal(classifyBacktickToken("npm test", ctx).kind, "code");
  assert.deepEqual(classifyBacktickToken("PR #24", ctx), { kind: "pr", number: 24, text: "PR #24", status: "awaiting" });
  assert.equal(inferPrStatus(23, ctx), "merged");
  assert.equal(inferPrStatus(22, ctx), "closed");
  assert.equal(inferPrStatus(99, ctx, "已合并 PR #99"), "merged");
  assert.equal(inferPrStatus(99, ctx, "已关闭 PR #99"), "closed");
});

test("markdown renderer emits locked token DOM classes, clickable files, PR dots, copyable refs, and white bold emphasis", () => {
  const prevDoc = globalThis.document;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const opened = [];
  const copied = [];
  globalThis.document = {
    createElement: (tag) => makeEl(tag),
    createTextNode: (txt) => ({ tagName: "#TEXT", textContent: txt, children: [] }),
  };
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (v) => { copied.push(v); } } }, configurable: true });
  try {
    const root = makeEl("div");
    renderMarkdown(
      root,
      "仓库 `tianxin1300/openmanus-v2` 分支 `feat/file-viewer-settings-slim-ui` SHA `ec9c304a`\n" +
        "修改 `frontend/js/markdown.mjs`，待审批：PR #24，已合并：PR #23，已关闭：PR #22\n" +
        "链接 https://github.com/tianxin1300/openmanus-v2/pull/26 命令 `npm test` 状态 **全部通过**",
      {
        onOpenFilePath: (p) => opened.push(p),
        knownRepos: ["tianxin1300/openmanus-v2"],
        repo: "tianxin1300/openmanus-v2",
        prStatuses: { 24: "awaiting", 23: "merged", 22: "closed", 26: "awaiting" },
      }
    );
    const nodes = walk(root);
    const fileBtn = nodes.find((n) => n.className === "inline-file");
    assert.ok(fileBtn);
    assert.equal(fileBtn.textContent, "frontend/js/markdown.mjs");
    fileBtn.click();
    assert.deepEqual(opened, ["frontend/js/markdown.mjs"]);

    const repoChip = nodes.find((n) => n.className === "inline-repo");
    assert.equal(repoChip?.textContent, "tianxin1300/openmanus-v2");

    const refs = nodes.filter((n) => String(n.className || "").startsWith("inline-ref "));
    assert.equal(refs.length, 2);
    refs[0].click();
    refs[1].click();
    assert.deepEqual(copied, ["feat/file-viewer-settings-slim-ui", "ec9c304a"]);

    const prWraps = nodes.filter((n) => n.className === "inline-pr-wrap");
    assert.equal(prWraps.length, 4);
    assert.deepEqual(
      prWraps.map((w) => w.children[0].dataset.status),
      ["awaiting", "merged", "closed", "awaiting"]
    );
    assert.equal(
      prWraps.every((w) => w.children[1].className === "inline-link inline-pr"),
      true
    );

    const cmdChip = nodes.find((n) => n.className === "inline-code");
    assert.equal(cmdChip?.textContent, "npm test");

    const strong = nodes.find((n) => n.className === "md-strong");
    assert.equal(strong?.textContent, "全部通过");
  } finally {
    globalThis.document = prevDoc;
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
  }
});

test("app.css locks inline annotation color tokens and forbids rainbow or green/red plain text leaks", async () => {
  const css = await readFile(new URL("../../frontend/styles/app.css", import.meta.url), "utf8");
  assert.match(css, /--tok-file:\s*#6ea8fe/i);
  assert.match(css, /--tok-link:\s*#6ea8fe/i);
  assert.match(css, /--tok-pr-awaiting:\s*#eab308/i);
  assert.match(css, /--tok-pr-merged:\s*#a855f7/i);
  assert.match(css, /--tok-pr-closed:\s*#858585/i);
  assert.match(css, /--tok-repo-bg:\s*#1e222a/i);
  assert.match(css, /--tok-repo-fg:\s*#9eb9db/i);
  assert.match(css, /--tok-ref-bg:\s*#1e222a/i);
  assert.match(css, /--tok-ref-fg:\s*#9eb9db/i);
  assert.match(css, /--code-chip-bg:\s*#1e222a/i);
  assert.match(css, /\.inline-file\s*\{[^}]*color:\s*var\(--tok-file\)/i);
  assert.match(css, /\.inline-link\s*\{[^}]*color:\s*var\(--tok-link\)[^}]*text-decoration:\s*underline/i);
  assert.match(css, /\.md-strong\s*\{[^}]*color:\s*#ffffff[^}]*font-weight:\s*600/i);
  // No stray green/red text outside diff lines & status dots
  assert.doesNotMatch(css, /\.stat-add\s*\{[^}]*#4ade80/i);
  assert.doesNotMatch(css, /\.stat-del\s*\{[^}]*#f87171/i);
  assert.doesNotMatch(css, /\.code-copy-btn\.copied\s*\{[^}]*#86efac/i);
  assert.doesNotMatch(css, /\.quick-badge\[data-ok="true"\]\s*\{[^}]*#86efac/i);
  assert.doesNotMatch(css, /\.file-type-badge\[data-type="js"\]/i);
  assert.doesNotMatch(css, /\.tok-kw\s*\{[^}]*#c792ea/i);
  assert.doesNotMatch(css, /\.tok-str\s*\{[^}]*#a5d6a7/i);
  assert.doesNotMatch(css, /\.tok-num\s*\{[^}]*#f6b26b/i);
  // Diff lines still use green and red
  assert.match(css, /\.fv-line-add\s*\{[^}]*rgba\(34,\s*197,\s*94/i);
  assert.match(css, /\.fv-line-del\s*\{[^}]*rgba\(239,\s*68,\s*68/i);
  assert.match(css, /\.diff-added\s*\{[^}]*#bbf7d0/i);
  assert.match(css, /\.diff-removed\s*\{[^}]*#fecaca/i);
});
