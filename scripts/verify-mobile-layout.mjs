import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const BASE_URL = process.env.FRONTEND_URL || "http://127.0.0.1:4173";
const OUT_DIR = process.env.SCREENSHOT_DIR || "artifacts";
fs.mkdirSync(OUT_DIR, { recursive: true });

async function checkHome(page, viewport, fixture, screenshotName) {
  await page.setViewportSize(viewport);
  await page.goto(`${BASE_URL}/?fixture=${fixture}`, { waitUntil: "networkidle" });
  await page.waitForSelector("#home-view:not([hidden])");
  await page.waitForSelector("#home-repo-btn");

  const report = await page.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return {
        left: b.left,
        right: b.right,
        top: b.top,
        bottom: b.bottom,
        width: b.width,
        height: b.height,
        cx: b.left + b.width / 2,
        cy: b.top + b.height / 2,
        hidden: el.hidden,
        text: (el.textContent || "").trim(),
      };
    };
    const labelEl = document.querySelector("#home-repo-label");
    let labelLines = 0;
    if (labelEl && labelEl.firstChild) {
      const range = document.createRange();
      range.selectNodeContents(labelEl);
      labelLines = range.getClientRects().length;
    }
    const home = document.querySelector("#home-view");
    return {
      vw: window.innerWidth,
      docScrollW: document.documentElement.scrollWidth,
      homeScrollW: home ? home.scrollWidth : 0,
      homeClientW: home ? home.clientWidth : 0,
      homeRect: r("#home-view"),
      topbar: r(".home-topbar"),
      repoBtn: r("#home-repo-btn"),
      repoLabel: r("#home-repo-label"),
      labelLines,
      repoMenu: r("#home-repo-menu"),
      searchBtn: r("#home-search-btn"),
      settingsBtn: r("#home-settings-btn"),
      refreshBtn: r("#home-refresh-btn"),
      avatar: r("#home-avatar"),
      pluginsRow: r("#home-plugins-row"),
      remoteRow: r("#home-remote-row"),
      repoHead: r(".repo-group-head"),
      convMain: r(".conv-main"),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      avatarBg: document.querySelector("#home-avatar") ? getComputedStyle(document.querySelector("#home-avatar")).backgroundColor : "",
      prColor: document.querySelector(".inline-pr") ? getComputedStyle(document.querySelector(".inline-pr")).color : "",
    };
  });

  // 0. Dark-grey background & layering check (no pure black rgb(0, 0, 0))
  assert.equal(report.bodyBg, "rgb(30, 30, 30)", `${fixture}@${viewport.width}: expected #1e1e1e dark-grey bg, got ${report.bodyBg}`);
  assert.notEqual(report.avatarBg, "rgb(30, 30, 30)", `${fixture}@${viewport.width}: avatar must stand out from #1e1e1e bg`);
  if (report.prColor) {
    assert.equal(report.prColor, "rgb(96, 165, 250)", `${fixture}@${viewport.width}: PR link blue contrast mismatch ${report.prColor}`);
  }

  // 1. No horizontal overflow
  assert.ok(
    report.docScrollW <= report.vw + 1,
    `${fixture}@${viewport.width}: doc horizontal overflow ${report.docScrollW} > ${report.vw}`
  );
  assert.ok(
    report.homeScrollW <= report.homeClientW + 1,
    `${fixture}@${viewport.width}: #home-view horizontal overflow ${report.homeScrollW} > ${report.homeClientW}`
  );

  // 2. Full-width home view on mobile (not shifted right)
  assert.ok(Math.abs(report.homeRect.left) <= 1, `${fixture}@${viewport.width}: home shifted left=${report.homeRect.left}`);
  assert.ok(Math.abs(report.homeRect.right - report.vw) <= 1, `${fixture}@${viewport.width}: home right=${report.homeRect.right} != ${report.vw}`);

  // 3. Single horizontal topbar row (not stacked vertically)
  assert.ok(report.topbar.height <= 56, `${fixture}@${viewport.width}: topbar too tall (${report.topbar.height}px)`);

  // 4. Repo selector is horizontal single-line, not vertical/truncated
  assert.ok(report.repoBtn.height <= 42, `${fixture}@${viewport.width}: repoBtn too tall (${report.repoBtn.height}px)`);
  assert.ok(report.repoBtn.width > report.repoBtn.height, `${fixture}@${viewport.width}: repoBtn appears vertical (${report.repoBtn.width}x${report.repoBtn.height})`);
  assert.equal(report.labelLines, 1, `${fixture}@${viewport.width}: repo label wrapped onto ${report.labelLines} lines`);
  assert.equal(report.repoLabel.text, "全部仓库");

  // 5. Top action icons + avatar sit horizontally on the same row and inside viewport
  const controls = [report.searchBtn, report.settingsBtn, report.refreshBtn, report.avatar];
  for (const c of controls) {
    assert.ok(c.left >= 0 && c.right <= report.vw + 1, `${fixture}@${viewport.width}: topbar control out of bounds ${JSON.stringify(c)}`);
  }
  const cys = controls.map((c) => c.cy);
  const spreadY = Math.max(...cys) - Math.min(...cys);
  assert.ok(spreadY <= 4, `${fixture}@${viewport.width}: topbar icons not horizontally aligned (cy spread=${spreadY})`);
  assert.ok(report.avatar.width <= 64, `${fixture}@${viewport.width}: avatar stretched (${report.avatar.width}px)`);
  assert.ok(report.repoBtn.right <= report.searchBtn.left + 1, `${fixture}@${viewport.width}: repoBtn overlaps searchBtn`);

  // 6. Left-edge alignment for quick rows, repo header, and conversation rows
  const leftEdges = [
    report.pluginsRow.left,
    report.remoteRow.left,
    report.repoHead.left,
    report.convMain?.left ?? report.pluginsRow.left,
  ];
  const spreadX = Math.max(...leftEdges) - Math.min(...leftEdges);
  assert.ok(spreadX <= 1, `${fixture}@${viewport.width}: rows left edges misaligned ${JSON.stringify(leftEdges)}`);

  // 7. Dropdown menu completely inside viewport when open
  if (fixture === "home-menu") {
    assert.equal(report.repoMenu.hidden, false, "home-menu dropdown should be visible");
    assert.ok(report.repoMenu.width >= 150, `dropdown too narrow (${report.repoMenu.width}px)`);
    assert.ok(report.repoMenu.left >= 0, `dropdown clipped on LEFT edge (left=${report.repoMenu.left})`);
    assert.ok(report.repoMenu.right <= report.vw + 1, `dropdown clipped on RIGHT edge (right=${report.repoMenu.right} > ${report.vw})`);
  }

  await page.screenshot({ path: path.join(OUT_DIR, screenshotName), fullPage: false });
  console.log(`PASS ${fixture}@${viewport.width}x${viewport.height} -> ${screenshotName} | topbar=${Math.round(report.topbar.height)}px repoBtn=${Math.round(report.repoBtn.width)}x${Math.round(report.repoBtn.height)} spreadY=${spreadY.toFixed(1)} spreadX=${spreadX.toFixed(1)} menu=${report.repoMenu.hidden ? "hidden" : `[${Math.round(report.repoMenu.left)},${Math.round(report.repoMenu.right)}]`}`);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await checkHome(page, { width: 390, height: 844 }, "home", "home.png");
  await checkHome(page, { width: 390, height: 844 }, "home-menu", "home-menu.png");
  await checkHome(page, { width: 375, height: 812 }, "home", "home-375.png");
  await checkHome(page, { width: 375, height: 812 }, "home-menu", "home-menu-375.png");
} finally {
  await browser.close();
}
