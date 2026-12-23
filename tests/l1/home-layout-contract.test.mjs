import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { shortRepoName, uniqueRepos } from "../../frontend/js/icons.mjs";

test("mobile home layout keeps Antigravity pill repo selector, 3-tier greys, divider-free spacing, and bottom composer", async () => {
  const html = await readFile(new URL("../../frontend/index.html", import.meta.url), "utf8");
  const css = await readFile(new URL("../../frontend/styles/app.css", import.meta.url), "utf8");
  const homeJs = await readFile(new URL("../../frontend/js/home.mjs", import.meta.url), "utf8");
  const appJs = await readFile(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");

  assert.match(html, /<section id="home-view" class="shell home-shell" hidden>/);
  assert.match(html, /id="home-repo-pick-btn"/);
  assert.match(html, /id="home-repo-pick-label">选择仓库</);
  assert.match(html, /id="home-composer"/);
  assert.match(html, /id="repo-sheet"/);

  assert.match(css, /\.home-shell\[hidden\]/);
  assert.match(css, /\.home-shell\s*\{[^}]*display:\s*grid/i);
  assert.match(css, /\.home-shell\s*\{[^}]*overflow-x:\s*clip/i);
  assert.match(css, /\.home-topbar\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/i);
  assert.doesNotMatch(css, /\.home-topbar\s*\{[^}]*36px/i);
  assert.match(css, /\.home-repo-btn\s*\{[^}]*display:\s*inline-flex[^}]*border-radius:\s*999px[^}]*white-space:\s*nowrap/is);
  assert.match(css, /#home-repo-label\s*\{[^}]*white-space:\s*nowrap/is);
  assert.match(css, /\.home-top-actions[^{]*\{[^}]*display:\s*flex[^}]*align-items:\s*center/is);
  assert.match(css, /\.home-repo-wrap\s+\.popover-menu\s*\{[^}]*left:\s*0;[^}]*transform:\s*none;/is);
  assert.doesNotMatch(css, /\.home-repo-wrap\s+\.popover-menu\s*\{[^}]*left:\s*50%/i);

  // Bare plus icons: zero circular border, zero background fill
  assert.match(css, /\.tool-circle\s*\{[^}]*border-radius:\s*0;[^}]*border:\s*0;[^}]*background:\s*transparent;/is);
  assert.match(css, /\.home-group-add\s*\{[^}]*border:\s*0;[^}]*border-radius:\s*0;[^}]*background:\s*transparent;/is);
  assert.match(css, /\.home-group-add:hover\s*\{[^}]*background:\s*transparent;/is);

  // Left-edge alignment: quick rows, group headers, project rows, and conv rows all align at 4px
  assert.match(css, /\.quick-row\s*\{[^}]*padding:\s*13px\s+4px/is);
  assert.match(css, /\.repo-group-head,\s*\.home-group-head\s*\{[^}]*padding:\s*6px\s+4px/is);
  assert.match(css, /\.home-project-row\s*\{[^}]*padding:\s*11px\s+4px/is);
  assert.match(css, /\.conv-main\s*\{[^}]*padding:\s*11px\s+8px\s+11px\s+4px/is);

  // Deduplication and short repo name helpers
  assert.deepEqual(uniqueRepos(["a/b", "a/b", " c/d "]), ["a/b", "c/d"]);
  assert.equal(shortRepoName("tianxin1300/openmanus-v2"), "openmanus-v2");
  assert.match(homeJs, /"项目"/);
  assert.match(homeJs, /"对话"/);
  assert.match(homeJs, /uniqueRepos/);
  assert.match(homeJs, /shortRepoName/);
  assert.match(homeJs, /openComposerRepoSheet/);
  // Home composer never defaults to allowedRepos[0]; opens repo sheet when unselected
  assert.match(appJs, /homeView\.getComposerRepo\(\)/);
  assert.match(appJs, /homeView\.openComposerRepoSheet/);
});
