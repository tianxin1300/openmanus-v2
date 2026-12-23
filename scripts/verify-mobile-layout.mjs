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
    const repoBtnEl = document.querySelector("#home-repo-btn");
    const composerEl = document.querySelector("#home-composer");
    const quickTexts = [...document.querySelectorAll(".quick-row")].map((x) => x.textContent.trim());
    const groupTitles = [...document.querySelectorAll(".home-group-toggle .repo-group-name")].map((x) => x.textContent.trim());
    const projectTexts = [...document.querySelectorAll(".home-project-name")].map((x) => x.textContent.trim());
    const menuItems = [...document.querySelectorAll("#home-repo-menu .popover-item")].map((x) => x.textContent.trim());
    const dividers = [".quick-row", ".home-group-head", ".conv-row"].map((sel) => {
      const el = document.querySelector(sel);
      return el ? getComputedStyle(el).borderBottomWidth : "0px";
    });
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      docScrollW: document.documentElement.scrollWidth,
      homeScrollW: home ? home.scrollWidth : 0,
      homeClientW: home ? home.clientWidth : 0,
      homeRect: r("#home-view"),
      topbar: r(".home-topbar"),
      repoBtn: r("#home-repo-btn"),
      repoLabel: r("#home-repo-label"),
      labelLines,
      repoRadius: repoBtnEl ? parseFloat(getComputedStyle(repoBtnEl).borderTopLeftRadius) : 0,
      repoMenu: r("#home-repo-menu"),
      searchBtn: r("#home-search-btn"),
      settingsBtn: r("#home-settings-btn"),
      refreshBtn: r("#home-refresh-btn"),
      avatar: r("#home-avatar"),
      pluginsRow: r("#home-plugins-row"),
      remoteRow: r("#home-remote-row"),
      repoHead: r(".home-group-head"),
      projectRow: r(".home-project-row"),
      convMain: r(".conv-main"),
      homeComposer: r("#home-composer"),
      composerBg: composerEl ? getComputedStyle(composerEl).backgroundColor : "",
      bodyBg: getComputedStyle(document.body).backgroundColor,
      avatarBg: document.querySelector("#home-avatar") ? getComputedStyle(document.querySelector("#home-avatar")).backgroundColor : "",
      prColor: document.querySelector(".inline-pr") ? getComputedStyle(document.querySelector(".inline-pr")).color : "",
      quickTexts,
      groupTitles,
      projectTexts,
      menuItems,
      dividers,
    };
  });

  // 0. Near-black #0D0D0F background + dark-grey composer + PR link contrast
  assert.equal(report.bodyBg, "rgb(13, 13, 15)", `${fixture}@${viewport.width}: expected #0d0d0f bg, got ${report.bodyBg}`);
  assert.equal(report.composerBg, "rgb(23, 23, 26)", `${fixture}@${viewport.width}: expected #17171a composer, got ${report.composerBg}`);
  assert.notEqual(report.avatarBg, "rgb(13, 13, 15)", `${fixture}@${viewport.width}: avatar should have dark-grey pill`);
  if (report.prColor) {
    assert.equal(report.prColor, "rgb(110, 168, 254)", `${fixture}@${viewport.width}: PR link contrast mismatch ${report.prColor}`);
  }

  // 1. No horizontal overflow
  assert.ok(report.docScrollW <= report.vw + 1, `${fixture}@${viewport.width}: doc overflow ${report.docScrollW} > ${report.vw}`);
  assert.ok(report.homeScrollW <= report.homeClientW + 1, `${fixture}@${viewport.width}: home overflow ${report.homeScrollW} > ${report.homeClientW}`);

  // 2. Full-width home view on mobile (or centered desktop shell <= 780px)
  if (viewport.width <= 780) {
    assert.ok(Math.abs(report.homeRect.left) <= 1, `${fixture}@${viewport.width}: home shifted left=${report.homeRect.left}`);
    assert.ok(Math.abs(report.homeRect.right - report.vw) <= 1, `${fixture}@${viewport.width}: home right=${report.homeRect.right} != ${report.vw}`);
  }

  // 3. Single horizontal topbar row + pill repo selector
  assert.ok(report.topbar.height <= 56, `${fixture}@${viewport.width}: topbar too tall (${report.topbar.height}px)`);
  assert.ok(report.repoRadius >= 16, `${fixture}@${viewport.width}: repo selector should be pill (r=${report.repoRadius})`);
  assert.ok(report.repoBtn.height <= 42, `${fixture}@${viewport.width}: repoBtn too tall (${report.repoBtn.height}px)`);
  assert.ok(report.repoBtn.width > report.repoBtn.height, `${fixture}@${viewport.width}: repoBtn vertical`);
  assert.equal(report.labelLines, 1, `${fixture}@${viewport.width}: repo label wrapped (${report.labelLines} lines)`);
  assert.equal(report.repoLabel.text, "全部仓库");

  // 4. Topbar controls horizontal alignment
  const controls = [report.searchBtn, report.settingsBtn, report.refreshBtn, report.avatar];
  for (const c of controls) {
    assert.ok(c.left >= 0 && c.right <= report.vw + 1, `${fixture}@${viewport.width}: control out of bounds`);
  }
  const cys = controls.map((c) => c.cy);
  const spreadY = Math.max(...cys) - Math.min(...cys);
  assert.ok(spreadY <= 4, `${fixture}@${viewport.width}: topbar icons misaligned (spreadY=${spreadY})`);

  // 5. Home redesign invariants: no 54/在线/›, divider-free, short repo names, bottom composer
  assert.deepEqual(report.quickTexts, ["插件", "遥控"]);
  assert.deepEqual(report.groupTitles, ["项目", "对话"]);
  assert.ok(report.projectTexts.includes("openmanus-v2") && !report.projectTexts.some((t) => t.includes("/")), `short repo names required: ${JSON.stringify(report.projectTexts)}`);
  assert.deepEqual(report.dividers, ["0px", "0px", "0px"], `home rows must have zero dividers: ${JSON.stringify(report.dividers)}`);
  assert.ok(report.homeComposer && report.homeComposer.hidden === false && report.homeComposer.height >= 70, "home bottom composer missing");
  assert.ok(report.homeComposer.bottom <= report.vh + 2, `home composer overflows bottom ${report.homeComposer.bottom} > ${report.vh}`);

  // 6. Left-edge alignment
  const leftEdges = [
    report.pluginsRow.left,
    report.remoteRow.left,
    report.repoHead.left,
    report.projectRow.left,
    report.convMain?.left ?? report.pluginsRow.left,
  ];
  const spreadX = Math.max(...leftEdges) - Math.min(...leftEdges);
  assert.ok(spreadX <= 1, `${fixture}@${viewport.width}: rows left edges misaligned ${JSON.stringify(leftEdges)}`);

  // 7. Deduplicated dropdown menu inside viewport
  if (fixture === "home-menu") {
    assert.equal(report.repoMenu.hidden, false, "home-menu dropdown should be visible");
    assert.equal(new Set(report.menuItems).size, report.menuItems.length, `duplicate repos in dropdown: ${JSON.stringify(report.menuItems)}`);
    assert.ok(report.repoMenu.left >= 0 && report.repoMenu.right <= report.vw + 1, "dropdown clipped");
  }

  await page.screenshot({ path: path.join(OUT_DIR, screenshotName), fullPage: false });
  console.log(`PASS ${fixture}@${viewport.width}x${viewport.height} -> ${screenshotName} | bg=${report.bodyBg} composer=${report.composerBg} spreadX=${spreadX.toFixed(1)}`);
}

async function checkChatStates(page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE_URL}/?fixture=empty-chat`, { waitUntil: "networkidle" });
  const emptyHidden = await page.evaluate(() => document.querySelector("#progress-panel")?.hidden);
  assert.equal(emptyHidden, true, "empty-chat must hide #progress-panel");

  await page.goto(`${BASE_URL}/?fixture=awaiting-approval`, { waitUntil: "networkidle" });
  const taskState = await page.evaluate(() => {
    const p = document.querySelector("#progress-panel");
    const c = document.querySelector("#composer");
    return {
      hidden: p?.hidden,
      step: document.querySelector("#progress-step")?.textContent?.trim(),
      count: document.querySelector("#progress-count")?.textContent?.trim(),
      pBottom: p?.getBoundingClientRect().bottom,
      cTop: c?.getBoundingClientRect().top,
    };
  });
  assert.equal(taskState.hidden, false);
  assert.equal(taskState.step, "等待审批");
  assert.equal(taskState.count, "4/5");
  assert.ok(taskState.pBottom <= taskState.cTop + 1, "progress pill must sit above composer");
  console.log(`PASS chat-states@390x844 | emptyHidden=${emptyHidden} step="${taskState.step}" count=${taskState.count}`);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await checkHome(page, { width: 390, height: 844 }, "home", "home.png");
  await checkHome(page, { width: 390, height: 844 }, "home-menu", "home-menu.png");
  await checkHome(page, { width: 375, height: 812 }, "home", "home-375.png");
  await checkHome(page, { width: 375, height: 812 }, "home-menu", "home-menu-375.png");
  await checkHome(page, { width: 1440, height: 900 }, "home", "home-desktop.png");
  await checkChatStates(page);
} finally {
  await browser.close();
}
