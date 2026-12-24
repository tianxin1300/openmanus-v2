import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { extname, join, resolve } from "node:path";
import { readFile } from "node:fs/promises";

const BASELINE_SHA = "056fe8e1f46c93fa95aa7a8f29ede8805f4bd6f2";
const MAX_DIFF_RATIO = 0.015;
const VIEWPORTS = [
  { name: "home-428", width: 428, height: 926 },
  { name: "home-390", width: 390, height: 844 },
];
const MIME = new Map([
  [".html", "text/html; charset=utf-8"], [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"], [".svg", "image/svg+xml"],
  [".png", "image/png"], [".ico", "image/x-icon"], [".woff2", "font/woff2"],
]);

function startStatic(dir) {
  return new Promise((res, rej) => {
    const server = http.createServer(async (req, resp) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        const rel = u.pathname === "/" ? "index.html" : decodeURIComponent(u.pathname).replace(/^\/+/, "");
        const target = resolve(dir, rel);
        if (target !== dir && !target.startsWith(dir + "/")) { resp.writeHead(403); resp.end(); return; }
        const body = await readFile(target);
        resp.writeHead(200, { "content-type": MIME.get(extname(target).toLowerCase()) || "application/octet-stream" });
        resp.end(body);
      } catch {
        resp.writeHead(404); resp.end("Not Found");
      }
    });
    server.on("error", rej);
    server.listen(0, "127.0.0.1", () => res({ server, port: server.address().port }));
  });
}

async function capture(browser, url, vp, outPath) {
  const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height }, locale: "zh-CN" });
  try {
    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForSelector("#home-view:not([hidden])");
    await page.waitForSelector(".conv-row");
    const count = await page.locator(".conv-row").count();
    assert.ok(count >= 2, `Expected >=2 rendered threads on ${url}, got ${count}`);
    const png = await page.screenshot({ path: outPath });
    return { png, count };
  } finally {
    await page.close();
  }
}

async function captureIntentFlow(browser, url, vp, outPath) {
  const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height }, locale: "zh-CN" });
  try {
    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForSelector("#chat-view:not([hidden])");
    await page.waitForSelector(".step-title");
    const body = await page.locator("body").innerText();
    const forbidden = ["已将补充纠偏指令加入当前任务", "已发送取消请求", "已恢复任务变更文件", "任务已取消。"];
    for (const phrase of forbidden) assert.equal(body.includes(phrase), false, "Forbidden fixed receipt: " + phrase);
    assert.match(body, /什么意思/);
    assert.match(body, /已完成 2\/12 章/);
    assert.match(body, /docs\/聚合体V2任务调度架构\.md/);
    assert.match(body, /文件改动保留/);
    assert.doesNotMatch(body, /github_installation_validation_failed|provider_all_unavailable|task_not_found|audit_do_timeout|longdoc_acceptance_failed/);
    const stepTitles = await page.locator(".step-title").allTextContents();
    assert.ok(stepTitles.length >= 4, "Expected chapter and server steps in the progress panel");
    for (const title of stepTitles) assert.match(title, /[\u3400-\u9fff]/u, "English-only step title: " + title);
    await page.screenshot({ path: outPath, fullPage: true });
    return { screenshot: outPath, stepTitles, forbiddenPhrases: forbidden.length, passed: true };
  } finally {
    await page.close();
  }
}

async function diffPng(browser, baseBuf, currBuf, diffPath) {
  const page = await browser.newPage();
  try {
    const res = await page.evaluate(async ({ a, b }) => {
      const load = (b64) => new Promise((ok, err) => {
        const img = new Image();
        img.onload = () => ok(img);
        img.onerror = err;
        img.src = "data:image/png;base64," + b64;
      });
      const [ia, ib] = await Promise.all([load(a), load(b)]);
      const w = Math.max(ia.width, ib.width);
      const h = Math.max(ia.height, ib.height);
      const mk = () => { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; };
      const ca = mk(), cb = mk(), cd = mk();
      const xa = ca.getContext("2d"), xb = cb.getContext("2d"), xd = cd.getContext("2d");
      xa.drawImage(ia, 0, 0); xb.drawImage(ib, 0, 0);
      const da = xa.getImageData(0, 0, w, h).data;
      const db = xb.getImageData(0, 0, w, h).data;
      const out = xd.createImageData(w, h);
      let diffPixels = 0;
      for (let i = 0; i < da.length; i += 4) {
        const delta = Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]);
        if (delta > 24) {
          diffPixels += 1;
          out.data[i] = 255; out.data[i + 1] = 64; out.data[i + 2] = 64; out.data[i + 3] = 255;
        } else {
          out.data[i] = da[i] >> 2; out.data[i + 1] = da[i + 1] >> 2; out.data[i + 2] = da[i + 2] >> 2; out.data[i + 3] = 255;
        }
      }
      xd.putImageData(out, 0, 0);
      return { width: w, height: h, diffPixels, totalPixels: w * h, ratio: diffPixels / (w * h), diffPng: cd.toDataURL("image/png").split(",")[1] };
    }, { a: baseBuf.toString("base64"), b: currBuf.toString("base64") });
    writeFileSync(diffPath, Buffer.from(res.diffPng, "base64"));
    return { width: res.width, height: res.height, diffPixels: res.diffPixels, totalPixels: res.totalPixels, ratio: res.ratio };
  } finally {
    await page.close();
  }
}

async function main() {
  const repoRoot = resolve(process.cwd());
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
  const artifactsDir = join(repoRoot, "artifacts");
  mkdirSync(artifactsDir, { recursive: true });
  const wtDir = join("/tmp", "openmanus-v2-baseline-wt");
  rmSync(wtDir, { recursive: true, force: true });
  execFileSync("git", ["-C", repoRoot, "worktree", "add", "--detach", wtDir, BASELINE_SHA], { stdio: "pipe" });

  let baseSrv, currSrv, browser;
  try {
    baseSrv = await startStatic(join(wtDir, "frontend"));
    currSrv = await startStatic(join(repoRoot, "frontend"));
    browser = await chromium.launch();
    const report = [];
    const intentFlowReport = [];
    for (const vp of VIEWPORTS) {
      const baseShot = await capture(browser, `http://127.0.0.1:${baseSrv.port}/?fixture=home`, vp, join(artifactsDir, `baseline-${vp.name}.png`));
      const currShot = await capture(browser, `http://127.0.0.1:${currSrv.port}/?fixture=home`, vp, join(artifactsDir, `current-${vp.name}.png`));
      const diff = await diffPng(browser, baseShot.png, currShot.png, join(artifactsDir, `diff-${vp.name}.png`));
      report.push({ viewport: vp.name, baseThreads: baseShot.count, currThreads: currShot.count, ...diff, maxAllowedRatio: MAX_DIFF_RATIO, pass: diff.ratio <= MAX_DIFF_RATIO });
      intentFlowReport.push(await captureIntentFlow(
        browser, "http://127.0.0.1:" + currSrv.port + "/?fixture=intent-flow", vp,
        join(artifactsDir, "intent-flow-" + vp.name + ".png")
      ));
    }
    writeFileSync(join(artifactsDir, "ui-baseline-diff-report.json"), JSON.stringify({ baselineCommit: BASELINE_SHA, report, intentFlow: intentFlowReport }, null, 2) + "\n");
    console.log(JSON.stringify({ check: "ui_baseline_screenshot_diff", baselineCommit: BASELINE_SHA, report, intentFlow: intentFlowReport }));
    const failed = report.filter((r) => !r.pass);
    if (failed.length) {
      for (const f of failed) process.stderr.write(`FAIL UI_DIFF ${f.viewport}: ratio=${(f.ratio * 100).toFixed(2)}% > ${(MAX_DIFF_RATIO * 100).toFixed(2)}%\n`);
      process.exitCode = 1;
    }
  } finally {
    await browser?.close();
    baseSrv?.server?.close();
    currSrv?.server?.close();
    try { execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", wtDir], { stdio: "ignore" }); } catch {}
    rmSync(wtDir, { recursive: true, force: true });
  }
}

main().catch((err) => { process.stderr.write(String(err.stack || err) + "\n"); process.exitCode = 1; });
