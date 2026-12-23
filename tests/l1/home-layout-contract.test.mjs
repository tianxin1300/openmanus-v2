import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("every CSS class declared in index.html exists in app.css", async () => {
  const html = await readFile(new URL("../../frontend/index.html", import.meta.url), "utf8");
  const css = await readFile(new URL("../../frontend/styles/app.css", import.meta.url), "utf8");
  const classes = new Set();
  for (const m of html.matchAll(/class="([^"]+)"/g)) {
    for (const c of m[1].split(/\s+/)) if (c) classes.add(c);
  }
  const missing = [...classes].filter(
    (c) => !new RegExp("\\." + c.replace(/-/g, "\\-") + "\\b").test(css)
  );
  assert.deepEqual(missing, [], "Missing CSS rules for HTML classes: " + missing.join(", "));
});

test("home mobile layout locks horizontal topbar, left-anchored dropdown, full-width shell, and aligned rows", async () => {
  const html = await readFile(new URL("../../frontend/index.html", import.meta.url), "utf8");
  const css = await readFile(new URL("../../frontend/styles/app.css", import.meta.url), "utf8");

  assert.match(html, /<section id="home-view" class="shell home-shell" hidden>/);
  assert.match(css, /\.home-shell\[hidden\]/);
  assert.match(css, /\.home-shell\s*\{[^}]*display:\s*grid/i);
  assert.match(css, /\.home-shell\s*\{[^}]*overflow-x:\s*clip/i);
  assert.match(css, /\.home-topbar\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/i);
  assert.doesNotMatch(css, /\.home-topbar\s*\{[^}]*36px/i);
  assert.match(css, /\.home-repo-btn\s*\{[^}]*display:\s*inline-flex[^}]*white-space:\s*nowrap/is);
  assert.match(css, /#home-repo-label\s*\{[^}]*white-space:\s*nowrap/is);
  assert.match(css, /\.home-top-actions[^{]*\{[^}]*display:\s*flex[^}]*align-items:\s*center/is);
  assert.match(css, /\.home-repo-wrap\s+\.popover-menu\s*\{[^}]*left:\s*0;[^}]*transform:\s*none;/is);
  assert.doesNotMatch(css, /\.home-repo-wrap\s+\.popover-menu\s*\{[^}]*left:\s*50%/i);
  // Left-edge alignment: quick rows, repo group head, and conv rows all use 4px left padding
  assert.match(css, /\.quick-row\s*\{[^}]*padding:\s*13px\s+4px/is);
  assert.match(css, /\.repo-group-head\s*\{[^}]*padding:\s*8px\s+4px/is);
  assert.match(css, /\.conv-main\s*\{[^}]*padding:\s*11px\s+8px\s+11px\s+4px/is);
});
