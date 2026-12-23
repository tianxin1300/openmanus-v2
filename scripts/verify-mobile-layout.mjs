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

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await checkHome(page, { width: 390, height: 844 }, "home", "home.png");
  await checkHome(page, { width: 390, height: 844 }, "home-menu", "home-menu.png");
  await checkHome(page, { width: 390, height: 844 }, "home-repo-sheet", "home-repo-sheet.png");
  await checkHome(page, { width: 375, height: 812 }, "home", "home-375.png");
  await checkHome(page, { width: 375, height: 812 }, "home-menu", "home-menu-375.png");
  await checkHome(page, { width: 1440, height: 900 }, "home", "home-desktop.png");
  await checkHomeSendRepoGuard(page);
  await checkChatStates(page);
  await checkTaskRestore(page);
} finally {
  await browser.close();
}


async function checkTaskRestore(page) {
  const repoA = "tianxin1300/openmanus-v2";
  const repoB = "tianxin1300/second-repo";
  const awaitingTask = {
    taskId: "restore-awaiting-001",
    repo: repoA,
    instruction: "修复历史任务恢复",
    status: "AWAITING_APPROVAL",
    branch: "code/restore-001",
    headSha: "a".repeat(40),
    pr: { number: 31, url: "https://github.com/tianxin1300/openmanus-v2/pull/31" },
    prNumber: 31,
    prUrl: "https://github.com/tianxin1300/openmanus-v2/pull/31",
    messages: [
      { role: "user", content: "修复历史任务恢复" },
      { role: "user", content: "补充：确保消息和文件卡完整恢复" },
    ],
    diff: [{ path: "frontend/js/task-actions.mjs", status: "modified", before: "old", after: "new", additions: 1, deletions: 1 }],
    createdAt: new Date(Date.now() - 180000).toISOString(),
    updatedAt: new Date(Date.now() - 30000).toISOString(),
    steps: [
      { id: "fix", title: "修复恢复链路", status: "completed", source: "model" },
      { id: "server-verification", title: "运行验证", status: "completed", source: "server" },
      { id: "server-pr", title: "创建 PR", status: "completed", source: "server" },
      { id: "server-approval", title: "等待用户审批", status: "in_progress", source: "server" },
    ],
  };
  const mergedTask = {
    taskId: "restore-merged-002",
    repo: repoA,
    instruction: "验证任务恢复测试",
    status: "DELIVERED",
    mergeSha: "c".repeat(40),
    prMerged: true,
    pr: { number: 26, url: "https://github.com/tianxin1300/openmanus-v2/pull/26", merged: true },
    prNumber: 26,
    prUrl: "https://github.com/tianxin1300/openmanus-v2/pull/26",
    diff: [{ path: "frontend/js/home.mjs", status: "modified", before: "a", after: "b", additions: 1, deletions: 1 }],
    createdAt: new Date(Date.now() - 360000).toISOString(),
    updatedAt: new Date(Date.now() - 60000).toISOString(),
    steps: [{ id: "server-verification", title: "验证任务恢复", status: "completed", source: "server" }],
  };
  const chatThread = {
    taskId: "chat-restore-004",
    threadType: "chat",
    repo: repoA,
    instruction: "解释一下任务状态机",
    status: "CHAT",
    modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
    createdAt: new Date(Date.now() - 500000).toISOString(),
    updatedAt: new Date(Date.now() - 90000).toISOString(),
    messages: [
      { role: "user", content: "解释一下任务状态机" },
      { role: "assistant", content: "状态机保证任务按受控转移推进。", kind: "chat", modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } },
      { role: "user", content: "需要改代码吗？" },
      { role: "assistant", content: "纯问答不会建分支、PR 或进度卡。", kind: "clarify", modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } },
    ],
    steps: [],
    diff: [],
    branch: null,
    pr: null,
  };
  const otherRepoTask = {
    taskId: "restore-other-003",
    repo: repoB,
    instruction: "另一仓库历史任务",
    status: "DELIVERED",
    createdAt: new Date(Date.now() - 720000).toISOString(),
    updatedAt: new Date(Date.now() - 120000).toISOString(),
    steps: [],
  };
  let chatCalls = 0;
  const routeApi = async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (p === "/api/session") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: true, user: { id: "u1", email: "dev@example.com" }, allowedRepos: [repoA] }) });
    }
    if (p === "/api/plugins") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mcp: { connected: true, toolCount: 10 } }) });
    }
    if (p === "/api/runtime/status") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ versionId: "ver-1" }) });
    }
    if (p === "/api/tasks") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ tasks: [awaitingTask, mergedTask, chatThread, otherRepoTask] }) });
    }
    if (p === "/api/tasks/" + awaitingTask.taskId) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(awaitingTask) });
    }
    if (p === "/api/tasks/" + awaitingTask.taskId + "/diff") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ diff: awaitingTask.diff, branch: awaitingTask.branch, headSha: awaitingTask.headSha }) });
    }
    if (p === "/api/tasks/" + mergedTask.taskId) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mergedTask) });
    }
    if (p === "/api/tasks/" + mergedTask.taskId + "/diff") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ diff: mergedTask.diff, branch: "main", headSha: mergedTask.mergeSha }) });
    }
    if (p === "/api/tasks/" + chatThread.taskId) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(chatThread) });
    }
    if (p === "/api/chat") { chatCalls += 1; }
    return route.continue();
  };

  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/**", routeApi);
  await page.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });
  await page.waitForSelector(".conv-title");
  const titles = await page.locator(".conv-title").allTextContents();
  assert.ok(titles.includes(awaitingTask.instruction), "awaiting task must appear in home list");
  assert.ok(titles.includes(mergedTask.instruction), "merged task must appear in home list");
  assert.ok(titles.includes(otherRepoTask.instruction), "server-returned task from second repo must remain visible");
  assert.equal(await page.locator(".conv-repo-subhead").count(), 2, "multi-repo tasks must group by repo");
  assert.equal(await page.locator(".conv-row", { hasText: mergedTask.instruction }).locator(".pr-status-dot").getAttribute("data-status"), "merged", "merged PR dot must render merged status");

  // Focus home input only: must not navigate, call /api/chat, or hide old threads
  await page.click("#home-message");
  assert.equal(chatCalls, 0, "focusing home input must not call /api/chat");
  assert.equal(await page.locator("#home-view").isVisible(), true, "focusing home input must stay on home");
  assert.equal(await page.locator(".conv-title").count(), 4, "focusing home input must not hide historical threads");
  assert.ok(titles.includes(chatThread.instruction), "persisted chat thread must appear in home list");

  // Selector picks composer repo ONLY; it must NOT enter repo workspace filter
  await page.click("#home-repo-pick-btn");
  await page.waitForSelector("#repo-sheet:not([hidden])");
  await page.click("#repo-sheet-list .repo-sheet-row[data-repo=\"" + repoA + "\"]");
  assert.equal((await page.locator("#home-repo-label").textContent()).trim(), "全部仓库", "selector pick must not enter workspace filter");
  assert.equal(await page.locator(".conv-title").count(), 4, "selector pick must keep all repos visible");

  // Clicking repo row enters that repo workspace (shows all its threads, does NOT force-focus input)
  await page.evaluate(() => document.activeElement?.blur());
  await page.click(".home-project-row[data-repo=\"" + repoA + "\"]");
  await page.waitForFunction((label) => document.querySelector("#home-repo-label")?.textContent?.trim() === label, "openmanus-v2");
  assert.equal(await page.locator("#home-view").isVisible(), true, "clicking repo row must stay on repo workspace view");
  const focusedId = await page.evaluate(() => document.activeElement?.id || "");
  assert.notEqual(focusedId, "home-message", "clicking repo row must not only focus input");
  const wsTitles = await page.locator(".conv-title").allTextContents();
  assert.equal(wsTitles.length, 3, "repo workspace must show all 3 threads for repoA (2 work + 1 chat)");
  assert.ok(!wsTitles.includes(otherRepoTask.instruction), "repo workspace must filter out other repos");

  // Open persisted chat/clarify thread: zero progress bar, zero files card, zero PR; survives full reload
  await Promise.all([
    page.waitForResponse((res) => res.url().includes("/api/tasks/" + chatThread.taskId) && !res.url().includes("/diff")),
    page.locator(".conv-row", { hasText: chatThread.instruction }).locator(".conv-main").click(),
  ]);
  await page.waitForSelector("#chat-view:not([hidden])");
  await page.waitForFunction(() => (document.querySelector("#conversation")?.textContent || "").includes("纯问答不会建分支"));
  assert.equal(await page.locator("#progress-panel").isVisible(), false, "chat thread must not render progress panel");
  assert.equal(await page.locator(".changed-files-card").count(), 0, "chat thread must not render files card");
  await Promise.all([
    page.waitForResponse((res) => res.url().includes("/api/tasks/" + chatThread.taskId) && !res.url().includes("/diff")),
    page.reload({ waitUntil: "networkidle" }),
  ]);
  await page.waitForSelector("#chat-view:not([hidden])");
  await page.waitForFunction(() => (document.querySelector("#conversation")?.textContent || "").includes("纯问答不会建分支"));
  assert.ok((await page.locator("#conversation").textContent()).includes("状态机保证任务按受控转移推进"), "reloaded chat thread must restore assistant message");
  assert.equal(await page.locator("#progress-panel").isVisible(), false, "reloaded chat thread must still hide progress panel");
  assert.equal(await page.locator(".changed-files-card").count(), 0, "reloaded chat thread must still have zero files card");
  await page.click("#nav-back");
  await page.waitForSelector("#home-view:not([hidden])");
  await page.waitForSelector(".conv-title");

  // Open merged task and wait for server TaskRecord + diff hydration
  await Promise.all([
    page.waitForResponse((res) => res.url().includes("/api/tasks/" + mergedTask.taskId) && !res.url().includes("/diff")),
    page.locator(".conv-row", { hasText: mergedTask.instruction }).locator(".conv-main").click(),
  ]);
  await page.waitForSelector("#chat-view:not([hidden])");
  await page.waitForFunction(() => document.querySelector("#progress-step")?.textContent?.trim() === "已合并");
  assert.equal((await page.locator("#progress-step").textContent()).trim(), "已合并");
  assert.ok((await page.locator("#progress-list").textContent()).includes("验证任务恢复"));
  assert.ok((await page.locator("#progress-pr").getAttribute("href")).includes("/pull/26"));
  await page.waitForSelector(".changed-files-card");
  assert.ok(await page.locator(".changed-files-card").isVisible());

  // Go back, open awaiting task (1st time), verify multi-turn messages + approval + PR + files card
  await page.click("#nav-back");
  await page.waitForSelector("#home-view:not([hidden])");
  await Promise.all([
    page.waitForResponse((res) => res.url().includes("/api/tasks/" + awaitingTask.taskId) && !res.url().includes("/diff")),
    page.locator(".conv-row", { hasText: awaitingTask.instruction }).locator(".conv-main").click(),
  ]);
  await page.waitForSelector("#chat-view:not([hidden])");
  await page.waitForFunction(() => (document.querySelector("#conversation")?.textContent || "").includes("PR 待审批"));
  assert.ok((await page.locator("#conversation").textContent()).includes("补充：确保消息和文件卡完整恢复"));
  assert.ok((await page.locator("#conversation").textContent()).includes("PR 待审批"));
  assert.equal(await page.locator("#approve-task").isVisible(), true);
  await page.waitForSelector(".changed-files-card");
  assert.ok(await page.locator(".changed-files-card").isVisible());

  // Return home and reopen the SAME task (2nd time): regression for notifiedStates blocking re-render
  await page.click("#nav-back");
  await page.waitForSelector("#home-view:not([hidden])");
  await Promise.all([
    page.waitForResponse((res) => res.url().includes("/api/tasks/" + awaitingTask.taskId) && !res.url().includes("/diff")),
    page.locator(".conv-row", { hasText: awaitingTask.instruction }).locator(".conv-main").click(),
  ]);
  await page.waitForSelector("#chat-view:not([hidden])");
  await page.waitForFunction(() => (document.querySelector("#conversation")?.textContent || "").includes("PR 待审批"));
  assert.ok((await page.locator("#conversation").textContent()).includes("PR 待审批"), "reopening same task must re-render assistant PR message");
  await page.waitForSelector(".changed-files-card");
  assert.ok(await page.locator(".changed-files-card").isVisible(), "reopening same task must re-render changed files card");

  // Full page reload recovery on /?repo=...&taskId=...
  await Promise.all([
    page.waitForResponse((res) => res.url().includes("/api/tasks/" + awaitingTask.taskId) && !res.url().includes("/diff")),
    page.reload({ waitUntil: "networkidle" }),
  ]);
  await page.waitForSelector("#chat-view:not([hidden])");
  await page.waitForFunction(() => (document.querySelector("#conversation")?.textContent || "").includes("补充：确保消息和文件卡完整恢复"));
  assert.ok((await page.locator("#conversation").textContent()).includes("补充：确保消息和文件卡完整恢复"), "reload must restore task.messages");
  assert.equal(await page.locator("#approve-task").isVisible(), true, "reload must restore approval state");
  assert.ok((await page.locator("#progress-pr").getAttribute("href")).includes("/pull/31"), "reload must restore PR link");
  await page.waitForSelector(".changed-files-card");
  assert.ok(await page.locator(".changed-files-card").isVisible(), "reload must restore changed files card");
  await page.screenshot({ path: path.join(OUT_DIR, "task-restore.png"), fullPage: false });
  await page.unroute("**/api/**", routeApi);
  console.log("PASS task-restore-verification | repo-workspace=true chat-reload=true multi-repo=true reopen=true reload=true");
}
