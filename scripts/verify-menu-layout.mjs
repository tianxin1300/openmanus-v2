import assert from "node:assert/strict";
import path from "node:path";

const BASE_URL = process.env.FRONTEND_URL || "http://127.0.0.1:4173";
const OUT_DIR = process.env.SCREENSHOT_DIR || "artifacts";
const VIEWPORT_428 = { width: 428, height: 926 };

async function assertSheetWithinViewport(page, label) {
  const geo = await page.evaluate(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const sheet = document.querySelector("#item-sheet");
    const r = sheet?.getBoundingClientRect();
    const outOfBounds = [];
    for (const el of sheet ? sheet.querySelectorAll(".item-menu-row, .plugins-card, .archived-row, button, input") : []) {
      if (el.hidden) continue;
      const b = el.getBoundingClientRect();
      if (b.width > 0 && (b.left < -1 || b.right > vw + 1)) {
        outOfBounds.push({ cls: el.className, left: b.left, right: b.right, vw });
      }
    }
    return {
      vw,
      vh,
      docScrollW: document.documentElement.scrollWidth,
      docScrollH: document.documentElement.scrollHeight,
      sheetHidden: sheet?.hidden,
      sheetRect: r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height } : null,
      outOfBounds,
    };
  });
  assert.equal(geo.sheetHidden, false, `${label}: #item-sheet must be visible`);
  assert.ok(geo.docScrollW <= geo.vw + 1, `${label}: horizontal overflow ${geo.docScrollW} > ${geo.vw}`);
  assert.ok(geo.docScrollH <= geo.vh + 1, `${label}: vertical page overflow ${geo.docScrollH} > ${geo.vh}`);
  assert.ok(geo.sheetRect.left >= -1 && geo.sheetRect.right <= geo.vw + 1, `${label}: sheet horizontal overflow`);
  assert.ok(geo.sheetRect.top >= -1 && geo.sheetRect.bottom <= geo.vh + 1, `${label}: sheet vertical overflow ${geo.sheetRect.bottom} > ${geo.vh}`);
  assert.deepEqual(geo.outOfBounds, [], `${label}: sheet inner elements clipped ${JSON.stringify(geo.outOfBounds)}`);
  return geo;
}

async function checkMenuFixtures428(page) {
  await page.setViewportSize(VIEWPORT_428);
  await page.goto(`${BASE_URL}/?fixture=home-item-menu`, { waitUntil: "networkidle" });
  await assertSheetWithinViewport(page, "home-item-menu@428");

  const menuInspect = await page.evaluate(() => {
    const labels = [...document.querySelectorAll("#item-sheet .item-menu-label")].map((x) => x.textContent.trim());
    const stack = document.querySelector("#item-sheet .item-menu-stack");
    const stackRows = [...(stack?.querySelectorAll(".item-menu-row") || [])];
    const rowBorders = stackRows.map((el) => {
      const s = getComputedStyle(el);
      return { top: s.borderTopWidth, bottom: s.borderBottomWidth, h: el.getBoundingClientRect().height };
    });
    const dividersInStack = stack?.querySelectorAll(".item-menu-divider").length || 0;
    const totalDividers = document.querySelectorAll("#item-sheet .item-menu-divider").length;
    const headerHidden = document.querySelector("#item-sheet-header")?.hidden;
    const moreBtn = document.querySelector(".conv-more-btn")?.getBoundingClientRect();
    return { labels, rowBorders, dividersInStack, totalDividers, headerHidden, moreBtn };
  });

  assert.deepEqual(menuInspect.labels, ["Rename", "Pin", "Mark Unread", "Archive", "Move to Group", "Copy", "Plugins", "Delete"]);
  assert.equal(menuInspect.dividersInStack, 0, "top 5 menu rows must have zero dividers");
  assert.equal(menuInspect.totalDividers, 3, "Copy, Plugins, and Delete have top hairline dividers");
  assert.equal(menuInspect.headerHidden, true, "main action sheet matches IMG_2796 without subheader clutter");
  assert.ok(menuInspect.moreBtn && menuInspect.moreBtn.width >= 44 && menuInspect.moreBtn.height >= 44, "conv-more-btn >= 44x44");
  for (const rb of menuInspect.rowBorders) {
    assert.equal(rb.top, "0px");
    assert.equal(rb.bottom, "0px");
    assert.ok(rb.h >= 44, `menu row height ${rb.h} < 44`);
  }
  await page.screenshot({ path: path.join(OUT_DIR, "home-item-menu-428.png"), fullPage: false });

  await page.goto(`${BASE_URL}/?fixture=task-plugins`, { waitUntil: "networkidle" });
  await assertSheetWithinViewport(page, "task-plugins@428");
  const pluginsText = await page.locator("#item-sheet-body").textContent();
  assert.ok(pluginsText.includes("openmanus-v2") && pluginsText.includes("PR #25") && pluginsText.includes("95671820-c213"));
  await page.screenshot({ path: path.join(OUT_DIR, "task-plugins-428.png"), fullPage: false });
  console.log("PASS menu-fixtures@428x926 | labels=8 dividerFreeTop5=true pluginsCards=true");
}

async function checkMenuInteractive428(page) {
  const repoA = "tianxin1300/openmanus-v2";
  const repoB = "tianxin1300/openmanus-gateway";
  const state = {
    tasks: [
      {
        taskId: "t-a",
        repo: repoA,
        status: "CHAT",
        threadType: "chat",
        instruction: "线程 Alpha",
        customTitle: null,
        pinned: false,
        unread: false,
        archived: false,
        branch: null,
        messages: [
          { role: "user", content: "Alpha 第一句" },
          { role: "assistant", content: "Alpha 回复内容" },
        ],
        createdAt: "2026-12-23T02:00:00.000Z",
        updatedAt: "2026-12-23T02:00:00.000Z",
      },
      {
        taskId: "t-b",
        repo: repoA,
        status: "DELIVERED",
        threadType: "work",
        instruction: "线程 Beta",
        customTitle: null,
        pinned: false,
        unread: false,
        archived: false,
        branch: "feat/beta",
        headSha: "deadbeef12345678",
        pr: { number: 36, url: "https://github.com/tianxin1300/openmanus-v2/pull/36", merged: true },
        mergeSha: "cafebabe9988",
        messages: [
          { role: "user", content: "实现 Beta" },
          { role: "assistant", content: "PR #36 已合并。" },
        ],
        createdAt: "2026-12-23T01:00:00.000Z",
        updatedAt: "2026-12-23T01:00:00.000Z",
      },
    ],
  };

  const sortTasks = () => [...state.tasks].sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || b.updatedAt.localeCompare(a.updatedAt));
  const routeHandler = async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname;
    if (p === "/api/session") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          user: { id: "u1", email: "dev@example.com" },
          allowedRepos: [repoA, repoB],
          settings: { approvalMode: "confirm_each", showArchived: false, alertIntensity: "normal", fontSize: "md", activeRepo: repoA },
          configuredProviders: { defaultProvider: "groq", defaultModel: "openai/gpt-oss-120b", providers: [{ provider: "groq", models: ["openai/gpt-oss-120b"] }] },
        }),
      });
    }
    if (p === "/api/tasks" && req.method() === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ repos: [repoA, repoB], tasks: sortTasks() }) });
    }
    const plugMatch = p.match(/^\/api\/tasks\/([^/]+)\/plugins$/);
    if (plugMatch) {
      const t = state.tasks.find((x) => x.taskId === plugMatch[1]);
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          taskId: t.taskId,
          repo: t.repo,
          repository: {
            name: t.repo,
            branch: t.branch || "main",
            branchHeadSha: t.headSha || "1234abcd5678ef00",
            pr: { number: t.pr?.number || null, url: t.pr?.url || null, state: t.pr ? "merged" : "none", statusLabel: t.pr ? `PR #${t.pr.number} · 已合并` : "未创建" },
          },
          deployment: {
            target: "openmanus-v2",
            latestVersionId: "ver-95671820-c213-4c14",
            latestDeployedAt: "2026-12-23T06:00:00Z",
            deployments: [
              { deploymentId: "dep-1", versionId: "ver-95671820-c213-4c14", createdOn: "2026-12-23T06:00:00Z", source: "api" },
              { deploymentId: "dep-0", versionId: "ver-11112222-aaaa-bbbb", createdOn: "2026-12-22T06:00:00Z", source: "wrangler" },
            ],
          },
          mcp: { service: "my-github-mcp", connected: true, toolCount: 12 },
          allowedRepos: [repoA, repoB],
        }),
      });
    }
    const moveMatch = p.match(/^\/api\/tasks\/([^/]+)\/move$/);
    if (moveMatch && req.method() === "POST") {
      const body = req.postDataJSON();
      const t = state.tasks.find((x) => x.taskId === moveMatch[1]);
      t.repo = body.targetRepo;
      t.updatedAt = new Date().toISOString();
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ taskId: t.taskId, repo: t.repo, moved: true, task: t }) });
    }
    const taskMatch = p.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch) {
      const t = state.tasks.find((x) => x.taskId === taskMatch[1]);
      if (req.method() === "PATCH") {
        Object.assign(t, req.postDataJSON());
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ task: t }) });
      }
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(t) });
    }
    if (p.endsWith("/diff")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ diff: [] }) });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  };

  await page.addInitScript(() => {
    window.__copiedText = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (txt) => { window.__copiedText = txt; } },
    });
  });
  await page.route("**/api/**", routeHandler);
  await page.setViewportSize(VIEWPORT_428);
  await page.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });
  await page.waitForSelector('.conv-row[data-task-id="t-b"] .conv-more-btn');

  // 1. Trigger from home list row -> Rename + persist across reload
  await page.click('.conv-row[data-task-id="t-b"] .conv-more-btn');
  await assertSheetWithinViewport(page, "home-menu-open@428");
  await page.click('#item-sheet [data-action="rename"]');
  await page.fill("#item-sheet input", "菜单重命名标题");
  await page.click('#item-sheet button[type="submit"]');
  await page.waitForFunction(() => document.querySelector('.conv-row[data-task-id="t-b"] .conv-title')?.textContent?.trim() === "菜单重命名标题");
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector('.conv-row[data-task-id="t-b"]');
  assert.equal((await page.locator('.conv-row[data-task-id="t-b"] .conv-title').textContent()).trim(), "菜单重命名标题");

  // 2. Pin -> moves t-b ahead of newer t-a + persists across reload
  await page.click('.conv-row[data-task-id="t-b"] .conv-more-btn');
  await page.click('#item-sheet [data-action="pin"]');
  await page.waitForFunction(() => document.querySelector(".conv-row")?.dataset?.taskId === "t-b");
  await page.reload({ waitUntil: "networkidle" });
  assert.equal(await page.locator(".conv-row").first().getAttribute("data-task-id"), "t-b");

  // 3. Mark Unread -> shows dot, opening thread clears dot
  await page.click('.conv-row[data-task-id="t-a"] .conv-more-btn');
  await page.click('#item-sheet [data-action="unread"]');
  await page.waitForSelector('.conv-row[data-task-id="t-a"] .unread-dot');
  await page.click('.conv-row[data-task-id="t-a"] .conv-main');
  await page.waitForSelector("#chat-view:not([hidden])");

  // 4. Trigger from Chat topbar #chat-more-btn -> Copy + Plugins (deployments + rebind)
  await page.click("#chat-more-btn");
  await assertSheetWithinViewport(page, "chat-topbar-menu@428");
  await page.click('#item-sheet [data-action="copy"]');
  const copied = await page.evaluate(() => window.__copiedText);
  assert.ok(copied.includes("Alpha 第一句") && copied.includes("Alpha 回复内容"), "Copy must copy full transcript");

  await page.click("#chat-more-btn");
  await page.click('#item-sheet [data-action="plugins"]');
  await page.waitForSelector(".plugins-panel");
  await assertSheetWithinViewport(page, "chat-plugins@428");
  await page.click('#item-sheet button:has-text("查看部署记录")');
  await page.waitForSelector(".deploy-history-list");
  await assertSheetWithinViewport(page, "deploy-history@428");
  await page.click("#item-sheet-back");
  await page.click("#plugins-rebind-repo-btn");
  await page.click(`#item-sheet button:has-text("${repoB}")`);
  await page.waitForFunction((r) => document.querySelector("#topbar-title")?.title === r, repoB);
  await page.waitForSelector(".plugins-panel");
  await page.waitForFunction((r) => document.querySelector(".plugins-panel")?.textContent?.includes(r), repoB);
  await page.click("#item-sheet-close");

  // 5. Return Home -> t-a unread dot cleared; Archive t-b -> restore via #home-archived-entry; Move to Group
  await page.click("#nav-back");
  await page.waitForSelector("#home-view:not([hidden])");
  assert.equal(await page.locator('.conv-row[data-task-id="t-a"] .unread-dot').count(), 0, "opening thread must clear unread dot");
  await page.click('.conv-row[data-task-id="t-b"] .conv-more-btn');
  await page.click('#item-sheet [data-action="archive"]');
  await page.waitForSelector("#home-archived-entry");
  assert.equal(await page.locator('.conv-row[data-task-id="t-b"]').count(), 0, "archived thread must hide from list");
  await page.click("#home-archived-entry");
  await page.waitForSelector(".archived-list");
  await assertSheetWithinViewport(page, "archived-sheet@428");
  await page.click('#item-sheet button:has-text("恢复")');
  await page.waitForFunction(() => document.querySelector("#item-sheet")?.hidden === true);
  await page.waitForSelector('.conv-row[data-task-id="t-b"]');

  await page.click('.conv-row[data-task-id="t-b"] .conv-more-btn');
  await page.click('#item-sheet [data-action="move"]');
  await page.click(`#item-sheet button:has-text("${repoB}")`);
  await page.waitForFunction(() => (document.querySelector('.conv-row[data-task-id="t-b"] .conv-meta')?.textContent || "").includes("openmanus-gateway"));
  await page.click('.home-project-row:has-text("openmanus-gateway")');
  await page.waitForSelector('.conv-row[data-task-id="t-b"] .conv-more-btn');

  await page.unroute("**/api/**", routeHandler);
  console.log("PASS menu-interactive@428x926 | triggers=both rename=true pin=true unread=true archive=true move=true copy=true plugins=true");
}

export async function runMenuVerification(page) {
  await checkMenuFixtures428(page);
  await checkMenuInteractive428(page);
}
