// Conversation-switch verification: 5 mocked conversations (3 chat + 2 work)
// with unique markers, reverse-order load delays, a delayed diff fetch, SSE
// replay and a pre-seeded duplicated cache. Rapid switching is recorded
// frame by frame (rAF); every frame must show only the skeleton, home, or a
// single conversation's markers with no duplicates.
//
// Usage (same shape as CI ui-screenshots):
//   PLAYWRIGHT_MODULE=/tmp/pw/node_modules/playwright node scripts/verify-conversation-switch.mjs
// Screenshots go to $SCREENSHOT_DIR or ~/workspace/openmanus-v2-five-fix.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FRONTEND_DIR = path.join(REPO_ROOT, "frontend");
const OUT_DIR = process.env.SCREENSHOT_DIR || path.join(os.homedir(), "workspace", "openmanus-v2-five-fix");
const REPO = "tianxin1300/openmanus-v2";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MIME = { ".html": "text/html", ".css": "text/css", ".mjs": "text/javascript", ".js": "text/javascript", ".svg": "image/svg+xml", ".json": "application/json" };
async function serveFrontend() {
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, "http://127.0.0.1").pathname;
      const file = path.join(FRONTEND_DIR, pathname === "/" ? "index.html" : pathname);
      if (!file.startsWith(FRONTEND_DIR)) throw new Error("outside frontend");
      const body = await readFile(file);
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404); res.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function chatThread(id, title, prefix, { missingAt = false } = {}) {
  const at = (min) => new Date(Date.UTC(2026, 11, 27, 0, min)).toISOString();
  return {
    taskId: id, threadType: "chat", status: "CHAT", repo: REPO, instruction: title,
    modelUsed: { provider: "p", model: "rotated-model", rotation: { from: "old-model", to: "rotated-model", reason: "429" } },
    createdAt: at(0), updatedAt: at(9), steps: [], diff: [], branch: null, pr: null,
    // Deliberately shuffled: rendering must follow seq, not array/at order.
    messages: [
      { role: "assistant", content: `final MARKER-${prefix}-4`, seq: 4, at: at(4), turnId: `${prefix}-t2`, modelUsed: { provider: "p", model: `model-${prefix.toLowerCase()}` } },
      { role: "user", content: `intro MARKER-${prefix}-1`, seq: 1, at: at(1), turnId: `${prefix}-t1` },
      { role: "user", content: `follow MARKER-${prefix}-3`, seq: 3, at: at(3), turnId: `${prefix}-t2` },
      { role: "assistant", content: `reply MARKER-${prefix}-2`, seq: 2, ...(missingAt ? {} : { at: at(2) }), turnId: `${prefix}-t1` },
    ],
  };
}

function workTask(id, title, prefix, prNumber, messages, diff) {
  return {
    taskId: id, threadType: "work", status: "DELIVERED", repo: REPO, instruction: title,
    mergeSha: "a".repeat(40), branch: `code/${prefix.toLowerCase()}`, headSha: "b".repeat(40),
    pr: { number: prNumber, url: `https://github.com/${REPO}/pull/${prNumber}`, merged: true },
    createdAt: new Date(Date.now() - 120000).toISOString(), updatedAt: new Date(Date.now() - 60000).toISOString(),
    steps: [{ id: "s1", title: "完成改动", status: "completed" }],
    messages, diff,
  };
}

const CHAT_A = "chat-00000000-0000-4000-8000-0000000000a1";
const CHAT_B = "chat-00000000-0000-4000-8000-0000000000b2";
const CHAT_C = "chat-00000000-0000-4000-8000-0000000000c3";
const tasks = new Map([
  [CHAT_A, chatThread(CHAT_A, "TITLE-A", "A")],
  [CHAT_B, chatThread(CHAT_B, "TITLE-B", "B", { missingAt: true })],
  [CHAT_C, chatThread(CHAT_C, "TITLE-C", "C")],
  ["work-w1", workTask("work-w1", "TITLE-W1", "W1", 41, [
    { role: "user", content: "work intro MARKER-W1-1", seq: 1, at: "2026-12-27T00:01:00.000Z", turnId: "w1-t1" },
    { role: "assistant", content: "work reply MARKER-W1-2", seq: 2, at: "2026-12-27T00:02:00.000Z", turnId: "w1-t1" },
    { role: "user", content: "work follow MARKER-W1-3", seq: 3, at: "2026-12-27T00:03:00.000Z", turnId: "w1-t2" },
  ], [{ path: "src/w1.js", status: "modified", before: "a", after: "b", additions: 1, deletions: 0 }])],
  ["work-w2", workTask("work-w2", "TITLE-W2", "W2", 42, [
    { role: "user", content: "work only MARKER-W2-1", seq: 1, at: "2026-12-27T00:01:00.000Z", turnId: "w2-t1" },
  ], [])],
]);
// Reverse-order delays: the first clicked resolves last.
const LOAD_DELAY = new Map([[CHAT_A, 700], [CHAT_B, 500], [CHAT_C, 300], ["work-w2", 200], ["work-w1", 100]]);
let w2DiffCalls = 0;

async function routeApi(route) {
  const url = new URL(route.request().url());
  const pathname = url.pathname;
  const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
  try {
    if (pathname === "/api/session") {
      return json({
        authenticated: true, user: { id: "u1", email: "qa@example.com" }, allowedRepos: [REPO],
        githubApp: { status: "connected", repositories: [{ id: "1", fullName: REPO, selected: true }] },
        settings: {},
      });
    }
    if (pathname === "/api/tasks") {
      return json({ tasks: [...tasks.values()].map((t) => ({
        taskId: t.taskId, repo: t.repo, instruction: t.instruction, status: t.status,
        threadType: t.threadType, updatedAt: t.updatedAt, prNumber: t.pr?.number, mergeSha: t.mergeSha,
      })) });
    }
    if (pathname === "/api/plugins") return json({ mcp: { connected: true, toolCount: 1 } });
    if (pathname === "/api/runtime/status") return json({ versionId: "mock" });
    const eventsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/events$/);
    if (eventsMatch) {
      const body = eventsMatch[1] === "work-w1"
        ? `event: task\ndata: ${JSON.stringify({ seq: 99, type: "status", at: "2026-12-27T00:11:00.000Z", data: { to: "DELIVERED" } })}\n\n`
        : "";
      return route.fulfill({ status: 200, contentType: "text/event-stream", body }).catch(() => {});
    }
    const diffMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/diff$/);
    if (diffMatch) {
      if (diffMatch[1] === "work-w2") {
        w2DiffCalls += 1;
        await sleep(w2DiffCalls === 1 ? 1000 : 50);
        return json({ diff: [{ path: "src/MARKER-W2-diff.js", status: "modified", before: "a", after: "b", additions: 1, deletions: 0 }], branch: "code/w2", headSha: "b".repeat(40) });
      }
      return json({ diff: tasks.get(diffMatch[1])?.diff || [], branch: "main", headSha: "b".repeat(40) });
    }
    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && tasks.has(taskMatch[1])) {
      if (route.request().method() === "PATCH") return json({ ok: true });
      await sleep(LOAD_DELAY.get(taskMatch[1]) || 0);
      return json(tasks.get(taskMatch[1]));
    }
    return json({ error: "not_found" }, 404);
  } catch {
    // Aborted by a switch epoch: nothing to fulfil.
  }
}

const markersOf = (page) => page.evaluate(() =>
  [...(document.querySelector("#conversation")?.innerText || "").matchAll(/MARKER-(?:W1|W2|A|B|C)-[A-Za-z0-9]+/g)].map((m) => m[0]));
const conversationText = (page) => page.evaluate(() => document.querySelector("#conversation")?.innerText || "");
const storedId = (page) => page.evaluate((repo) => JSON.parse(localStorage.getItem("v2_conversations") || "{}")[repo] ?? null, REPO);
const cacheCount = (page, id) => page.evaluate((taskId) => {
  const items = JSON.parse(localStorage.getItem("openmanus_chats_v2") || "[]");
  return items.find((item) => item.id === taskId)?.msgs?.length ?? 0;
}, id);

async function openFromHome(page, title) {
  await page.waitForSelector("#home-view:not([hidden]) .conv-row");
  await page.locator(".conv-row", { hasText: title }).locator(".conv-main").click();
  await page.waitForSelector("#chat-view:not([hidden])");
}
async function backHome(page) {
  await page.click("#nav-back");
  await page.waitForSelector("#home-view:not([hidden]) .conv-row");
}
async function settleOn(page, title, expectedMarkers) {
  await openFromHome(page, title);
  await page.waitForFunction(
    (markers) => markers.every((m) => (document.querySelector("#conversation")?.innerText || "").includes(m)),
    expectedMarkers,
  );
  await sleep(120);
  assert.deepEqual(await markersOf(page), expectedMarkers, `${title} settle sequence`);
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const { server, baseUrl } = await serveFrontend();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "zh-CN" });
    // Pre-seed stock duplicated cache for chat A (pending copies, no turnId).
    await page.addInitScript(({ repo, chatA }) => {
      if (sessionStorage.getItem("switch-verify-seeded") === "1") return;
      sessionStorage.setItem("switch-verify-seeded", "1");
      localStorage.removeItem("v2_conversations");
      const synced = (content, seq, at) => ({ role: seq % 2 ? "user" : "assistant", content, seq, at, syncState: "synced" });
      localStorage.setItem("openmanus_chats_v2", JSON.stringify([{
        id: chatA, repo, title: "TITLE-A",
        msgs: [
          synced("intro MARKER-A-1", 1, "2026-12-27T00:01:00.000Z"),
          synced("reply MARKER-A-2", 2, "2026-12-27T00:02:00.000Z"),
          synced("follow MARKER-A-3", 3, "2026-12-27T00:03:00.000Z"),
          synced("follow MARKER-A-3", 3, "2026-12-27T00:03:00.000Z"),
          { role: "user", content: "follow MARKER-A-3", at: "2026-12-27T00:04:00.000Z", syncState: "pending" },
          { role: "assistant", content: "final MARKER-A-4", at: "2026-12-27T00:05:00.000Z", syncState: "pending" },
        ],
      }]));
    }, { repo: REPO, chatA: CHAT_A });
    await page.route("**/api/**", routeApi);
    await page.goto(baseUrl + "/", { waitUntil: "networkidle" });
    await page.waitForSelector("#home-view:not([hidden]) .conv-row");
    assert.equal(await page.locator(".conv-row").count(), 5);

    // Frame recorder: marker set + skeleton + home on every animation frame.
    await page.evaluate(() => {
      window.__switchFrames = [];
      const record = () => {
        const text = document.querySelector("#conversation")?.innerText || "";
        window.__switchFrames.push({
          markers: [...text.matchAll(/MARKER-(?:W1|W2|A|B|C)-[A-Za-z0-9]+/g)].map((m) => m[0]),
          skeleton: Boolean(document.querySelector(".conversation-loading")),
          home: !document.querySelector("#home-view")?.hidden,
        });
        window.__switchRaf = requestAnimationFrame(record);
      };
      window.__switchRaf = requestAnimationFrame(record);
    });

    // Rapid switching with reverse-order delays; none of A/B/C may confirm.
    await openFromHome(page, "TITLE-A");
    await page.waitForSelector(".conversation-loading");
    const skeletonBg = await page.evaluate(() => getComputedStyle(document.querySelector(".skeleton-bar")).backgroundColor);
    assert.notEqual(skeletonBg, "rgba(0, 0, 0, 0)", "skeleton bars are solid, not a transparent overlay");
    assert.deepEqual(await markersOf(page), [], "no cached preview during load");
    await page.screenshot({ path: path.join(OUT_DIR, "conversation-switch-skeleton.png") });
    await backHome(page);
    for (const title of ["TITLE-B", "TITLE-C"]) {
      await openFromHome(page, title);
      await sleep(70);
      await backHome(page);
    }
    // W2 restores, its diff fetch is delayed; leave before it resolves.
    await openFromHome(page, "TITLE-W2");
    await page.waitForFunction(() => (document.querySelector("#conversation")?.innerText || "").includes("MARKER-W2-1"));
    await backHome(page);
    await settleOn(page, "TITLE-W1", ["MARKER-W1-1", "MARKER-W1-2", "MARKER-W1-3"]);
    await sleep(1400); // late W2 diff + SSE replay window
    assert.ok(!(await conversationText(page)).includes("MARKER-W2"), "late diff must not leak into W1");
    assert.ok(!(await page.evaluate(() => document.querySelector("#conversation")?.textContent || "")).includes("MARKER-W2"), "late diff card must not leak into W1 (textContent)");
    assert.ok(!(await conversationText(page)).includes("PR #42"), "late W2 summary must not leak into W1");
    assert.ok(!(await conversationText(page)).includes("PR #41 已合并"), "SSE replay must not duplicate the terminal summary");
    assert.equal(await storedId(page), null, "no chat confirmed yet, stored id untouched by late loads");
    await page.screenshot({ path: path.join(OUT_DIR, "conversation-switch-work.png") });
    await backHome(page);
    assert.equal(await storedId(page), null, "nav-back clears stored id");

    // Settle each conversation; sequence, stored id and cache must be exact.
    await settleOn(page, "TITLE-C", ["MARKER-C-1", "MARKER-C-2", "MARKER-C-3", "MARKER-C-4"]);
    assert.equal(await storedId(page), CHAT_C);
    await page.fill("#message", "draft that must not survive a switch");
    await backHome(page);
    await settleOn(page, "TITLE-A", ["MARKER-A-1", "MARKER-A-2", "MARKER-A-3", "MARKER-A-4"]);
    assert.equal(await page.locator("#message").inputValue(), "", "composer input cleared on switch");
    assert.equal(await page.locator("#conversation .msg-model").count(), 1, "old replies do not inherit task modelUsed");
    const cacheAfterA = await cacheCount(page, CHAT_A);
    assert.equal(cacheAfterA, 4, "stock duplicate cache cleaned to server count");
    await page.screenshot({ path: path.join(OUT_DIR, "conversation-switch-chat-mobile.png") });
    await backHome(page);

    await settleOn(page, "TITLE-B", ["MARKER-B-1", "MARKER-B-2", "MARKER-B-3", "MARKER-B-4"]);
    const times = await page.locator("#conversation .msg-time").allTextContents();
    assert.equal(times[1], "", "message without at shows no fabricated time");
    assert.notEqual(times[2], "", "non-first user keeps its own time");
    await backHome(page);

    // W2 settle: delayed diff now lands here, summary exactly once, twice.
    for (let visit = 0; visit < 2; visit += 1) {
      await openFromHome(page, "TITLE-W2");
      await page.waitForFunction(() => (document.querySelector("#conversation")?.textContent || "").includes("MARKER-W2-diff"));
      await sleep(150);
      const text = await conversationText(page);
      assert.equal(text.split("已合并").length - 1, 1, "terminal summary exactly once");
      assert.equal(await storedId(page), null, "work load never writes stored id (only confirmed chat does)");
      await backHome(page);
      assert.equal(await storedId(page), null, "nav-back clears stored id after work");
    }

    // Repeat A: cache must not grow across switches.
    await settleOn(page, "TITLE-A", ["MARKER-A-1", "MARKER-A-2", "MARKER-A-3", "MARKER-A-4"]);
    assert.equal(await cacheCount(page, CHAT_A), cacheAfterA, "cache count stable across switches");
    assert.equal(await storedId(page), CHAT_A);
    await backHome(page);

    // Desktop settle screenshot.
    await page.setViewportSize({ width: 1440, height: 1000 });
    await settleOn(page, "TITLE-B", ["MARKER-B-1", "MARKER-B-2", "MARKER-B-3", "MARKER-B-4"]);
    await page.screenshot({ path: path.join(OUT_DIR, "conversation-switch-chat-desktop.png") });
    await backHome(page);
    await page.screenshot({ path: path.join(OUT_DIR, "conversation-switch-home.png") });

    const frames = await page.evaluate(() => {
      cancelAnimationFrame(window.__switchRaf);
      return window.__switchFrames;
    });
    assert.ok(frames.length > 50, `expected many recorded frames, got ${frames.length}`);
    for (const [index, frame] of frames.entries()) {
      const owners = new Set(frame.markers.map((m) => m.split("-")[1]));
      assert.ok(owners.size <= 1, `frame ${index} mixes conversations: ${frame.markers.join(",")}`);
      assert.equal(new Set(frame.markers).size, frame.markers.length, `frame ${index} duplicates markers: ${frame.markers.join(",")}`);
      if (frame.skeleton) assert.deepEqual(frame.markers, [], `frame ${index} shows markers over skeleton`);
    }
    console.log(`PASS conversation-switch | frames=${frames.length} screenshots=${OUT_DIR}`);
  } finally {
    await browser.close();
    server.close();
  }
}

await main();
