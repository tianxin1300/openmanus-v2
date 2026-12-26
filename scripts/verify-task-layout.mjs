import assert from "node:assert/strict";
import path from "node:path";

const BASE_URL = process.env.FRONTEND_URL || "http://127.0.0.1:4173";
const OUT_DIR = process.env.SCREENSHOT_DIR || "artifacts";

async function assertNoTaskHorizontalOverflow(page, label, viewport) {
  const geo = await page.evaluate(() => {
    const vw = window.innerWidth;
    const chat = document.querySelector("#chat-view");
    const box = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left, right: b.right, width: b.width };
    };
    const outOfBounds = [];
    for (const sel of [".progress-panel", ".changed-files-card", ".code-card", ".message", "#composer", "#message"]) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.hidden) continue;
        const b = el.getBoundingClientRect();
        if (b.width > 0 && (b.left < -1 || b.right > vw + 1)) {
          outOfBounds.push({ sel, left: b.left, right: b.right, vw });
        }
      }
    }
    const topbar = document.querySelector(".topbar")?.getBoundingClientRect();
    const conv = document.querySelector("#conversation");
    const convRect = conv?.getBoundingClientRect();
    const dock = document.querySelector(".composer-dock")?.getBoundingClientRect();
    const compRect = document.querySelector("#composer")?.getBoundingClientRect();
    const lastMsg = conv?.lastElementChild?.getBoundingClientRect();
    return {
      vw,
      vh: window.innerHeight,
      docScrollW: document.documentElement.scrollWidth,
      bodyScrollW: document.body.scrollWidth,
      docScrollH: document.documentElement.scrollHeight,
      bodyScrollH: document.body.scrollHeight,
      chatScrollW: chat ? chat.scrollWidth : 0,
      chatClientW: chat ? chat.clientWidth : 0,
      topbarTop: topbar?.top ?? 0,
      topbarBottom: topbar?.bottom ?? 0,
      convTop: convRect?.top ?? 0,
      convBottom: convRect?.bottom ?? 0,
      convOverflowY: conv ? getComputedStyle(conv).overflowY : "",
      dockTop: dock?.top ?? 0,
      composerBottom: compRect?.bottom ?? 0,
      composer: box(document.querySelector("#composer")),
      lastMsgBottom: lastMsg?.bottom ?? 0,
      outOfBounds,
    };
  });
  assert.ok(geo.docScrollW <= geo.vw + 1, `${label}@${viewport.width}: doc overflow ${geo.docScrollW} > ${geo.vw}`);
  assert.ok(geo.bodyScrollW <= geo.vw + 1, `${label}@${viewport.width}: body overflow ${geo.bodyScrollW} > ${geo.vw}`);
  assert.ok(geo.chatScrollW <= geo.chatClientW + 1, `${label}@${viewport.width}: chat overflow ${geo.chatScrollW} > ${geo.chatClientW}`);
  assert.ok(geo.docScrollH <= geo.vh + 1, `${label}@${viewport.width}: vertical page overflow ${geo.docScrollH} > ${geo.vh}`);
  assert.ok(geo.bodyScrollH <= geo.vh + 1, `${label}@${viewport.width}: body vertical overflow ${geo.bodyScrollH} > ${geo.vh}`);
  assert.ok(geo.topbarTop >= -1 && geo.topbarBottom <= geo.vh, `${label}@${viewport.width}: topbar clipped`);
  assert.ok(geo.composerBottom <= geo.vh + 1, `${label}@${viewport.width}: composer bottom overflows viewport ${geo.composerBottom} > ${geo.vh}`);
  assert.ok(geo.convBottom <= geo.dockTop + 2, `${label}@${viewport.width}: conversation occluded by composer dock ${geo.convBottom} > ${geo.dockTop}`);
  assert.ok(["auto", "scroll"].includes(geo.convOverflowY), `${label}@${viewport.width}: conversation must scroll independently (${geo.convOverflowY})`);
  assert.deepEqual(geo.outOfBounds, [], `${label}@${viewport.width}: elements exceed viewport: ${JSON.stringify(geo.outOfBounds)}`);
}

export async function checkTaskViewports(page) {
  for (const vp of [{ width: 375, height: 812 }, { width: 390, height: 844 }, { width: 428, height: 926 }]) {
    await page.setViewportSize(vp);
    await page.goto(`${BASE_URL}/?fixture=awaiting-approval`, { waitUntil: "networkidle" });
    await page.waitForSelector("#progress-panel:not([hidden])");
    await assertNoTaskHorizontalOverflow(page, "awaiting-approval", vp);
    if (vp.width === 428) {
      await page.screenshot({ path: path.join(OUT_DIR, "task-428.png"), fullPage: false });
    }
  }
  const longTokenTask = {
    taskId: "overflow-check-007de4ae",
    repo: "tianxin1300/openmanus-v2",
    instruction: "校验长错误说明与超长路径换行",
    status: "FAILED",
    error: "创建分支步骤未能完成，任务尚未交付；没有文件被写入。请检查 GitHub App 对目标仓库的访问权限、当前分支是否存在，以及目标文件路径是否正确，再重试。",
    branch: "code/task-007de4ae-long-unbroken-branch-name",
    headSha: "0ecba198a787cc10292ada6043c027e670863a48",
    pr: null,
    messages: [
      { role: "user", content: "检查 src/orchestrator/very/deeply/nested/module/runner-checkpoint-handler.mjs 的提交 0ecba198a787cc10292ada6043c027e670863a48" },
      { role: "assistant", content: "创建分支时，GitHub 没有确认目标分支创建成功；本次任务没有继续修改文件。请检查仓库授权和分支名称后重试。目标文件：`src/orchestrator/very/deeply/nested/module/runner-checkpoint-handler.mjs`，当前基线 SHA：`0ecba198a787cc10292ada6043c027e670863a48`。" },
    ],
    diff: [{ path: "src/orchestrator/very/deeply/nested/module/runner-checkpoint-handler.mjs", status: "modified", before: "a", after: "b", additions: 1, deletions: 1 }],
    createdAt: new Date(Date.now() - 60000).toISOString(),
    updatedAt: new Date().toISOString(),
    steps: [
      { id: "server-branch", title: "创建工作分支", status: "completed", source: "server" },
      { id: "apply-file-changes", title: "修改目标文件", status: "failed", source: "model", error: "模型没有生成可应用的文件修改，任务尚未交付；请补充明确的修改内容后重试。" },
      { id: "server-verification", title: "服务端验证", status: "pending", source: "server" },
      { id: "server-pr", title: "创建 Pull Request", status: "pending", source: "server" },
      { id: "server-approval", title: "等待审批", status: "pending", source: "server" },
    ],
  };
  const routeLong = async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/session") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: true, user: { id: "u1", email: "qa@example.com" }, allowedRepos: ["tianxin1300/openmanus-v2"] }) });
    if (p === "/api/tasks/" + longTokenTask.taskId) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(longTokenTask) });
    if (p === "/api/tasks/" + longTokenTask.taskId + "/diff") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ diff: longTokenTask.diff, branch: longTokenTask.branch, headSha: longTokenTask.headSha }) });
    if (p === "/api/tasks") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ tasks: [longTokenTask] }) });
    if (p === "/api/plugins") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mcp: { connected: true, toolCount: 10 } }) });
    if (p === "/api/runtime/status") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ versionId: "ver-1" }) });
    return route.continue();
  };
  await page.route("**/api/**", routeLong);
  try {
    for (const vp of [{ width: 375, height: 812 }, { width: 390, height: 844 }, { width: 428, height: 926 }]) {
      await page.setViewportSize(vp);
      await page.goto(`${BASE_URL}/?repo=tianxin1300/openmanus-v2&taskId=${longTokenTask.taskId}`, { waitUntil: "networkidle" });
      await page.waitForSelector("#progress-panel:not([hidden])");
      if (await page.locator("#progress-details").isHidden()) {
        await page.locator(".progress-summary").click();
      }
      await page.waitForSelector("#progress-details:not([hidden])");
      const visibleErrorCopy = (await page.locator("#conversation").innerText()) + " " + (await page.locator("#progress-panel").innerText());
      assert.match(visibleErrorCopy, /任务尚未交付/);
      assert.doesNotMatch(visibleErrorCopy, /model_returned_no_patches|unrecognized_tool_failure|unknown_error|step_timeout/i);
      const visibleStepTitles = await page.locator(".step-title").allInnerTexts();
      assert.ok(visibleStepTitles.every((title) => /[\u3400-\u9fff]/u.test(title)), `non-Chinese progress title at ${vp.width}: ${visibleStepTitles.join(" | ")}`);
      assert.equal(await page.locator("#progress-pr").isVisible(), false, `task without PR must NOT show #progress-pr at ${vp.width}`);
      await assertNoTaskHorizontalOverflow(page, "long-tokens-no-pr", vp);
      if (vp.width === 428) {
        await page.screenshot({ path: path.join(OUT_DIR, "task-long-error-428.png"), fullPage: false });
      }
    }
  } finally {
    await page.unroute("**/api/**", routeLong);
  }
  console.log("PASS task-viewports | 375/390/428 overflow=0 no-pr-hidden=true");
}


export async function checkTaskRestore(page) {
  const repoA = "tianxin1300/openmanus-v2";
  const repoB = "tianxin1300/second-repo";
  const awaitingTask = {
    taskId: "restore-awaiting-001",
    repo: repoA,
    instruction: "修复历史任务恢复",
    status: "AWAITING_APPROVAL",
    branch: "code/restore-001",
    headSha: "a".repeat(40),
    ci: { status: "completed", conclusion: "success", headSha: "a".repeat(40), runId: 31, runIds: [31] },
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
    if (p === "/api/tasks/restore-invalid-404") return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "thread_not_found" }) });
    if (p === "/api/tasks/restore-temporary-503") return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "service_unavailable" }) });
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
  await page.addInitScript(() => { if (sessionStorage.getItem("v2_restore_cleaned") !== "1") { localStorage.removeItem("v2_conversations"); sessionStorage.setItem("v2_restore_cleaned", "1"); } });
  await page.route("**/api/**", routeApi);
  await page.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });

  await page.evaluate((id) => localStorage.setItem("v2_conversations", JSON.stringify({ "tianxin1300/openmanus-v2": id })), chatThread.taskId);
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("#chat-view:not([hidden])");
  await page.waitForFunction(() => (document.querySelector("#conversation")?.textContent || "").includes("纯问答不会建分支"));
  assert.ok((await page.locator("#conversation").textContent()).includes("状态机保证任务按受控转移推进"), "valid persisted ID must restore complete history");

  await page.evaluate(() => { const url = new URL(location.href); url.searchParams.delete("taskId"); url.searchParams.delete("thread"); history.replaceState({}, "", url); localStorage.setItem("v2_conversations", JSON.stringify({ "tianxin1300/openmanus-v2": "restore-temporary-503" })); });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("#chat-view:not([hidden])");
  await page.waitForSelector("#conversation button:has-text(\"重试读取\")");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("v2_conversations") || "{}")["tianxin1300/openmanus-v2"]), "restore-temporary-503");

  await page.evaluate(() => { const url = new URL(location.href); url.searchParams.delete("taskId"); url.searchParams.delete("thread"); history.replaceState({}, "", url); localStorage.setItem("v2_conversations", JSON.stringify({ "tianxin1300/openmanus-v2": "restore-invalid-404" })); });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("#home-view:not([hidden])");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("v2_conversations") || "{}")["tianxin1300/openmanus-v2"]), undefined);

  await page.evaluate(() => localStorage.removeItem("v2_conversations"));
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("#home-view:not([hidden])");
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
  await page.waitForFunction((taskId) => document.querySelector("#progress-panel")?.dataset.taskId === taskId && document.querySelector("#approve-task") && !document.querySelector("#approve-task").hidden, awaitingTask.taskId);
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
