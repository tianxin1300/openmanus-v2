import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { checkTaskViewports, checkTaskRestore } from "./verify-task-layout.mjs";
import { runMenuVerification } from "./verify-menu-layout.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const BASE_URL = process.env.FRONTEND_URL || "http://127.0.0.1:4173";
const OUT_DIR = process.env.SCREENSHOT_DIR || "artifacts";
fs.mkdirSync(OUT_DIR, { recursive: true });

async function checkHome(page, viewport, fixture, screenshotName) {
  await page.setViewportSize(viewport);
  await page.goto(`${BASE_URL}/?fixture=${fixture}`, { waitUntil: "networkidle" });

  const report = await page.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return {
        left: b.left, right: b.right, top: b.top, bottom: b.bottom,
        width: b.width, height: b.height,
        cx: (b.left + b.right) / 2, cy: (b.top + b.bottom) / 2,
        hidden: el.hidden,
        text: el.textContent?.trim() || "",
      };
    };
    const labelEl = document.querySelector("#home-repo-label");
    const labelLineHeight = labelEl ? parseFloat(getComputedStyle(labelEl).lineHeight) || 18 : 18;
    const labelLines = labelEl ? Math.round(labelEl.getBoundingClientRect().height / labelLineHeight) : 0;
    const home = document.querySelector("#home-view");
    const repoBtnEl = document.querySelector("#home-repo-btn");
    const composerEl = document.querySelector("#home-composer");
    const quickTexts = [...document.querySelectorAll(".quick-row-body strong")].map((x) => x.textContent.trim());
    const groupTitles = [...document.querySelectorAll(".repo-group-name")].map((x) => x.textContent.trim());
    const projectRows = [...document.querySelectorAll(".home-project-row")];
    const projectTexts = projectRows.map((x) => x.querySelector(".home-project-name")?.textContent.trim() || "");
    const projectHasNestedBtn = projectRows.some((x) => Boolean(x.querySelector("button, .home-group-add")));
    const groupHeads = [...document.querySelectorAll(".home-group-head")].map((h) => ({
      title: h.querySelector(".repo-group-name")?.textContent.trim(),
      hasAdd: Boolean(h.querySelector(".home-group-add")),
    }));
    const plusButtons = [
      document.querySelector("#home-open-context"),
      document.querySelector("#open-context"),
      document.querySelector(".home-group-add"),
    ].filter(Boolean).map((el) => {
      const s = getComputedStyle(el);
      return { id: el.id || el.className, border: s.borderTopWidth, radius: s.borderTopLeftRadius, bg: s.backgroundColor };
    });
    const menuItems = [...document.querySelectorAll("#home-repo-menu .popover-item")].map((x) => x.textContent.trim());
    const dividers = [
      document.querySelector(".quick-row"),
      document.querySelector(".home-project-row"),
      document.querySelector(".conv-row"),
    ].filter(Boolean).map((el) => getComputedStyle(el).borderBottomWidth);

    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      docScrollW: document.documentElement.scrollWidth,
      docScrollH: document.documentElement.scrollHeight,
      bodyScrollH: document.body.scrollHeight,
      homeScrollRect: r(".home-scroll"),
      homeDockRect: r(".home-composer-dock"),
      homeScrollW: home ? home.scrollWidth : 0,
      homeClientW: home ? home.clientWidth : 0,
      homeRect: r("#home-view"),
      topbar: r(".home-topbar"),
      repoBtn: r("#home-repo-btn"),
      repoLabel: r("#home-repo-label"),
      labelLines,
      repoRadius: repoBtnEl ? parseFloat(getComputedStyle(repoBtnEl).borderTopLeftRadius) : 0,
      repoMenu: r("#home-repo-menu"),
      repoPickBtn: r("#home-repo-pick-btn"),
      repoPickLabel: document.querySelector("#home-repo-pick-label")?.textContent?.trim(),
      repoSheet: r("#repo-sheet"),
      repoSheetItems: [...document.querySelectorAll("#repo-sheet-list .repo-sheet-row")].map((row) => ({
        text: row.querySelector(".home-project-name")?.textContent?.trim(),
        selected: row.classList.contains("is-selected"),
        hasCheck: Boolean(row.querySelector(".repo-sheet-check svg")),
      })),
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
      groupHeads,
      projectTexts,
      projectHasNestedBtn,
      plusButtons,
      menuItems,
      dividers,
    };
  });

  // 0. Required deep-grey #1E1E1E background + dark-grey composer + PR link contrast
  assert.equal(report.bodyBg, "rgb(30, 30, 30)", `${fixture}@${viewport.width}: expected #1e1e1e bg, got ${report.bodyBg}`);
  assert.equal(report.composerBg, "rgb(23, 23, 26)", `${fixture}@${viewport.width}: expected #17171a composer, got ${report.composerBg}`);
  assert.notEqual(report.avatarBg, "rgb(13, 13, 15)", `${fixture}@${viewport.width}: avatar should have dark-grey pill`);
  if (report.prColor) {
    assert.equal(report.prColor, "rgb(110, 168, 254)", `${fixture}@${viewport.width}: PR link contrast mismatch ${report.prColor}`);
  }

  // 1. No horizontal overflow & home cards/composer inside viewport
  assert.ok(report.docScrollW <= report.vw + 1, `${fixture}@${viewport.width}: doc overflow ${report.docScrollW} > ${report.vw}`);
  assert.ok(report.homeScrollW <= report.homeClientW + 1, `${fixture}@${viewport.width}: home overflow ${report.homeScrollW} > ${report.homeClientW}`);
  assert.ok(report.homeComposer.left >= -1 && report.homeComposer.right <= report.vw + 1, `${fixture}@${viewport.width}: #home-composer out of bounds [${report.homeComposer.left}, ${report.homeComposer.right}] > ${report.vw}`);
  assert.ok(report.docScrollH <= report.vh + 1, `${fixture}@${viewport.width}: vertical page overflow ${report.docScrollH} > ${report.vh}`);
  assert.ok(report.bodyScrollH <= report.vh + 1, `${fixture}@${viewport.width}: body vertical overflow ${report.bodyScrollH} > ${report.vh}`);
  assert.ok(report.topbar.top >= -1 && report.topbar.bottom <= report.vh, `${fixture}@${viewport.width}: topbar clipped`);
  if (report.homeScrollRect && report.homeDockRect) {
    assert.ok(report.homeScrollRect.bottom <= report.homeDockRect.top + 2, `${fixture}@${viewport.width}: home scroll occluded by composer dock`);
  }

  // 2. Full-width home view on mobile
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

  // 5. Home redesign invariants + bare plus icons + repo picker bar
  assert.deepEqual(report.quickTexts, ["插件", "遥控"]);
  assert.deepEqual(report.groupTitles, ["项目", "对话"]);
  assert.deepEqual(report.groupHeads, [
    { title: "项目", hasAdd: false },
    { title: "对话", hasAdd: true },
  ], `only 对话 row may host + button: ${JSON.stringify(report.groupHeads)}`);
  assert.equal(report.projectHasNestedBtn, false, "project rows must not host trailing + or button");
  for (const pb of report.plusButtons) {
    assert.equal(pb.border, "0px", `plus icon ${pb.id} must have zero border`);
    assert.equal(pb.radius, "0px", `plus icon ${pb.id} must have zero border-radius`);
    assert.equal(pb.bg, "rgba(0, 0, 0, 0)", `plus icon ${pb.id} must have transparent bg`);
  }
  assert.ok(report.projectTexts.includes("openmanus-v2") && !report.projectTexts.some((t) => t.includes("/")), `short repo names required: ${JSON.stringify(report.projectTexts)}`);
  assert.deepEqual(report.dividers, ["0px", "0px", "0px"], `home rows must have zero dividers: ${JSON.stringify(report.dividers)}`);
  assert.ok(report.repoPickBtn && report.repoPickBtn.bottom <= report.homeComposer.top + 2 && (report.homeComposer.top - report.repoPickBtn.bottom) <= 16, `repo picker row must sit snugly above #home-composer (gap=${report.homeComposer.top - report.repoPickBtn.bottom})`);
  assert.ok(report.homeComposer && report.homeComposer.hidden === false && report.homeComposer.height >= 70, "home bottom composer missing");
  assert.ok(report.homeComposer.bottom <= report.vh + 2, `home composer overflows bottom ${report.homeComposer.bottom} > ${report.vh}`);
  if (fixture !== "home-repo-sheet") {
    assert.equal(report.repoPickLabel, "选择仓库", `initial home repo picker should be unselected: ${report.repoPickLabel}`);
  } else {
    assert.equal(report.repoPickLabel, "openmanus-v2");
    assert.equal(report.repoSheet?.hidden, false, "repo-sheet should be visible");
    assert.ok(report.repoSheetItems.some((x) => x.text === "openmanus-v2" && x.selected && x.hasCheck), "selected repo must show checkmark");
  }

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
  console.log(`PASS ${fixture}@${viewport.width}x${viewport.height} -> ${screenshotName} | bg=${report.bodyBg} spreadX=${spreadX.toFixed(1)}`);
}

async function checkAuthorizationSheet(page) {
  await page.setViewportSize({ width: 428, height: 926 });
  let githubAppStatusCalls = 0;
  await page.route("**/api/connections/github/app", async (route) => {
    githubAppStatusCalls += 1;
    const repositories = githubAppStatusCalls === 1
      ? [{ id: "1", fullName: "tianxin1300/openmanus-v2", selected: true }, { id: "2", fullName: "tianxin1300/second-repo", selected: false }]
      : [{ id: "1", fullName: "tianxin1300/openmanus-v2", selected: true }];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "connected", appConfigured: true, account: { login: "tianxin1300", id: "219831868" }, installationId: "193439823", installationSettingsUrl: "https://github.com/settings/installations/193439823", repositories, selectedRepositoryIds: ["1"] }) });
  });
  await page.route("**/api/connections", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      github: { status: "needs_setup", configured: false, bindingName: "MCP_DISPATCH_TOKEN", repositories: [] },
      cloudflare: { status: "needs_setup", configured: false, bindingName: "CLOUDFLARE_API_TOKEN", workerName: "openmanus-v2", versionId: null },
      checkedAt: "fixture",
    }),
  }));
  await page.goto(`${BASE_URL}/?fixture=home`, { waitUntil: "networkidle" });
  await page.click("#home-plugins-row");
  await page.waitForFunction(() => {
    const sheet = document.querySelector("#tools-sheet");
    return sheet && !sheet.hidden && document.querySelector("#tools-title")?.textContent === "插件";
  });
  await page.waitForSelector("#tools-subview .cfg-group");
  const report = await page.evaluate(() => {
    const sheet = document.querySelector("#tools-sheet");
    const body = document.querySelector("#tools-body");
    const sub = document.querySelector("#tools-subview");
    const rect = (el) => {
      const b = el.getBoundingClientRect();
      return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height };
    };
    return {
      vw: innerWidth, vh: innerHeight,
      docScrollW: document.documentElement.scrollWidth,
      docScrollH: document.documentElement.scrollHeight,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      sheet: rect(sheet), body: rect(body), sub: rect(sub),
      bodyScrollH: body.scrollHeight, bodyClientH: body.clientHeight,
      bodyOverflowY: getComputedStyle(body).overflowY,
      cardCount: sub.querySelectorAll(".cfg-group").length,
      repositoryCheckboxCount: sub.querySelectorAll(".github-app-repository input[type=checkbox]").length,
      reselectButton: Boolean(sub.querySelector(".github-app-card [data-action='reselect']")),
      text: sub.textContent,
    };
  });
  assert.equal(report.bodyBg, "rgb(30, 30, 30)");
  assert.ok(report.docScrollW <= report.vw + 1, `authorization sheet horizontal overflow: ${report.docScrollW}`);
  assert.ok(report.docScrollH <= report.vh + 1, `authorization sheet document overflow: ${report.docScrollH}`);
  assert.ok(report.sheet.left >= -1 && report.sheet.right <= report.vw + 1, "authorization sheet exceeds viewport width");
  assert.ok(report.sheet.top >= -1 && report.sheet.bottom <= report.vh + 1, "authorization sheet exceeds viewport height");
  assert.equal(report.bodyOverflowY, "auto", "authorization content must scroll inside the sheet");
  assert.ok(report.bodyScrollH > report.bodyClientH, "portrait authorization content should exercise internal scrolling");
  const scrollCheck = await page.evaluate(() => {
    const body = document.querySelector("#tools-body");
    body.scrollTop = body.scrollHeight;
    return { scrollTop: body.scrollTop, maxScroll: body.scrollHeight - body.clientHeight, lastCardBottom: document.querySelector("#tools-subview .cfg-group:last-child").getBoundingClientRect().bottom, bodyBottom: body.getBoundingClientRect().bottom };
  });
  assert.ok(scrollCheck.scrollTop > 0 && scrollCheck.maxScroll > 0, "authorization sheet did not scroll");
  assert.ok(scrollCheck.lastCardBottom <= scrollCheck.bodyBottom + 1, "last authorization card is unreachable by scrolling");
  console.log(`PASS authorization-scroll@428x926 | scrollTop=${scrollCheck.scrollTop}/${scrollCheck.maxScroll}`);
  assert.equal(report.cardCount, 3, "authorization page must show GitHub App and both server credential cards");
  assert.equal(report.repositoryCheckboxCount, 2, "GitHub App must show live Installation repositories for secondary selection");
  assert.equal(report.reselectButton, true, "GitHub App must expose the reselect repositories entry point");
  assert.match(report.text, /GitHub 服务端凭据/);
  assert.match(report.text, /Cloudflare 服务端凭据/);
  assert.match(report.text, /未配置服务端凭据/);
  await page.screenshot({ path: path.join(OUT_DIR, "authorization-428.png"), fullPage: false });
  await page.context().route("https://github.com/settings/installations/193439823", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>GitHub Installation settings fixture</title>" }));
  const popupPromise = page.context().waitForEvent("page");
  await page.click("#tools-subview .github-app-card [data-action='reselect']");
  const installationPage = await popupPromise;
  await installationPage.close();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => !document.querySelector("#tools-subview")?.textContent.includes("second-repo"));
  assert.ok(githubAppStatusCalls >= 2, "returning from GitHub Installation settings must refresh the live repository scope");
  await page.setViewportSize({ width: 926, height: 428 });
  const landscape = await page.evaluate(() => {
    const sheet = document.querySelector("#tools-sheet");
    const body = document.querySelector("#tools-body");
    const b = sheet.getBoundingClientRect();
    return { vw: innerWidth, vh: innerHeight, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, left: b.left, right: b.right, top: b.top, bottom: b.bottom, overflowY: getComputedStyle(body).overflowY };
  });
  assert.ok(landscape.docW <= landscape.vw + 1, `authorization landscape horizontal overflow: ${landscape.docW}`);
  assert.ok(landscape.docH <= landscape.vh + 1, `authorization landscape vertical overflow: ${landscape.docH}`);
  assert.ok(landscape.left >= -1 && landscape.right <= landscape.vw + 1 && landscape.top >= -1 && landscape.bottom <= landscape.vh + 1, "authorization sheet exceeds landscape viewport");
  assert.equal(landscape.overflowY, "auto", "landscape authorization content must scroll inside the sheet, not the page");
  await page.screenshot({ path: path.join(OUT_DIR, "authorization-926x428.png"), fullPage: false });
  console.log(`PASS authorization-sheet@428x926 + 926x428 | cards=${report.cardCount} body=${report.bodyScrollH}/${report.bodyClientH}`);
}

async function checkHomeSendRepoGuard(page) {
  let chatCalls = 0;
  let lastPayload = null;
  await page.route("**/api/chat", async (route) => {
    chatCalls += 1;
    lastPayload = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ kind: "chat", reply: "已收到", modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } }),
    });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE_URL}/?fixture=home`, { waitUntil: "networkidle" });
  await page.fill("#home-message", "检查首页选仓拦截");
  await page.click("#home-send");

  // Unselected repo must open #repo-sheet instead of defaulting or sending
  const sheetOpen = await page.evaluate(() => ({
    sheetHidden: document.querySelector("#repo-sheet")?.hidden,
    homeHidden: document.querySelector("#home-view")?.hidden,
    msgVal: document.querySelector("#home-message")?.value,
  }));
  assert.equal(sheetOpen.sheetHidden, false, "sending without repo must open #repo-sheet");
  assert.equal(sheetOpen.homeHidden, false, "must stay on home while choosing repo");
  assert.equal(sheetOpen.msgVal, "检查首页选仓拦截", "typed prompt must be preserved");
  assert.equal(chatCalls, 0, "must not call /api/chat before repo is picked");

  await page.click('#repo-sheet-list .repo-sheet-row[data-repo="tianxin1300/openmanus-v2"]');
  await page.waitForSelector("#chat-view:not([hidden])");
  assert.equal(chatCalls, 1, "picking repo from sheet should create thread via /api/chat");
  assert.equal(lastPayload?.repo, "tianxin1300/openmanus-v2");
  assert.equal(lastPayload?.message, "检查首页选仓拦截");
  assert.equal(lastPayload?.taskId ?? null, null);
  console.log(`PASS home-send-guard@390x844 | repo=${lastPayload?.repo}`);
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

const browser = await chromium.launch(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : undefined);
try {
  const page = await browser.newPage();
  await checkHome(page, { width: 390, height: 844 }, "home", "home.png");
  await checkHome(page, { width: 390, height: 844 }, "home-menu", "home-menu.png");
  await checkHome(page, { width: 390, height: 844 }, "home-repo-sheet", "home-repo-sheet.png");
  await checkHome(page, { width: 375, height: 812 }, "home", "home-375.png");
  await checkHome(page, { width: 375, height: 812 }, "home-menu", "home-menu-375.png");
  await checkHome(page, { width: 428, height: 926 }, "home", "home-428.png");
  await checkHome(page, { width: 926, height: 428 }, "home", "home-landscape.png");
  await checkHome(page, { width: 1440, height: 900 }, "home", "home-desktop.png");
  await checkAuthorizationSheet(page);
  await checkHomeSendRepoGuard(page);
  await checkChatStates(page);
  await checkTaskViewports(page);
  await checkTaskRestore(page);
  await runMenuVerification(page);
} finally {
  await browser.close();
}