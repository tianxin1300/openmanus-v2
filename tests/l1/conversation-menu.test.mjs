import test from "node:test";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../../src/index.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord } from "../../src/workflow/task-store.mjs";
import { formatThreadTranscript } from "../../frontend/js/task-actions.mjs";

const b64url = (value) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

async function makeAccessFixture() {
  const keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  jwk.kid = "kid-menu-1";
  const aud = "aud-menu";
  const issuer = "https://team.cloudflareaccess.com";
  const now = Math.floor(Date.now() / 1000);
  const header = b64url({ alg: "RS256", typ: "JWT", kid: "kid-menu-1" });
  const payload = b64url({ sub: "user-menu", email: "menu@example.com", aud, iss: issuer, iat: now, exp: now + 300 });
  const signingInput = header + "." + payload;
  const sig = Buffer.from(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(signingInput))
  ).toString("base64url");
  return { jwt: signingInput + "." + sig, jwks: { keys: [jwk] }, issuer, aud };
}

class FakeStorage {
  constructor() { this.map = new Map(); this.alarm = null; }
  async get(k) { return this.map.has(k) ? structuredClone(this.map.get(k)) : undefined; }
  async put(k, v) { this.map.set(k, structuredClone(v)); }
  async setAlarm(t) { this.alarm = t; }
}

class FakeNamespace {
  constructor(Factory) { this.Factory = Factory; this.objects = new Map(); }
  idFromName(name) { return name; }
  get(name) {
    if (!this.objects.has(name)) {
      const storage = new FakeStorage();
      const instance = new this.Factory({ storage }, {});
      this.objects.set(name, { storage, instance });
    }
    const { instance } = this.objects.get(name);
    return { fetch: (input, init) => instance.fetch(new Request(input, init)) };
  }
}

function makeEnv(access, extra = {}) {
  const tasks = new FakeNamespace(TaskRecord);
  const audit = new FakeNamespace(AuditRecord);
  const env = {
    ...githubAppTestBindings(),
    PROVIDER: "groq",
    GROQ_API_KEY: "test-groq-key",
    AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2,tianxin1300/other-repo",
    CF_ACCESS_TEAM_DOMAIN: access.issuer,
    CF_ACCESS_AUD: access.aud,
    TASKS: tasks,
    AUDIT: audit,
    ...extra,
  };
  return { env, tasks, audit };
}

async function seedTask(env, task) {
  return createTaskRecord(env, { version: 1, ...task });
}

function req(access, path, method = "GET", body = null) {
  const headers = { "Cf-Access-Jwt-Assertion": access.jwt };
  const init = { method, headers };
  if (body !== null) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return new Request("https://v2.example" + path, init);
}

function withFetch(access, handler) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const u = typeof input === "string" ? input : input.url;
    if (u.startsWith(access.issuer + "/cdn-cgi/access/certs")) return Response.json(access.jwks);
    return handler(u, init);
  };
  return () => { globalThis.fetch = orig; };
}

test("Rename, Pin, Mark Unread, and Archive persist in TaskRecord and survive list reloads", async () => {
  const access = await makeAccessFixture();
  const { env } = makeEnv(access);
  const repo = "tianxin1300/openmanus-v2";
  const restore = withFetch(access, (u) => { throw new Error("unexpected_fetch:" + u); });
  try {
    await seedTask(env, {
      taskId: "t-old",
      repo,
      userId: "user-menu",
      correlationId: "c-old",
      status: "CHAT",
      threadType: "chat",
      instruction: "旧对话标题",
      messages: [{ role: "user", content: "旧对话标题" }, { role: "assistant", content: "完整保留的正文" }],
      createdAt: "2026-12-20T01:00:00.000Z",
      updatedAt: "2026-12-20T01:00:00.000Z",
    });
    await seedTask(env, {
      taskId: "t-new",
      repo,
      userId: "user-menu",
      correlationId: "c-new",
      status: "DELIVERED",
      threadType: "work",
      instruction: "较新的任务",
      createdAt: "2026-12-21T01:00:00.000Z",
      updatedAt: "2026-12-21T01:00:00.000Z",
    });

    // Rename + Pin + Mark Unread on t-old
    const patch1 = await worker.fetch(
      req(access, `/api/tasks/t-old?repo=${encodeURIComponent(repo)}`, "PATCH", {
        customTitle: "  核心对话重命名  ",
        pinned: true,
        unread: true,
      }),
      env
    );
    assert.equal(patch1.status, 200);
    const p1Body = await patch1.json();
    assert.equal(p1Body.task.customTitle, "核心对话重命名");
    assert.equal(p1Body.task.pinned, true);
    assert.equal(p1Body.task.unread, true);

    // Verify list order (pinned t-old comes before newer t-new) & unread flag
    const list1 = await (await worker.fetch(req(access, "/api/tasks?includeArchived=1"), env)).json();
    assert.deepEqual(list1.tasks.map((t) => t.taskId), ["t-old", "t-new"]);
    assert.equal(list1.tasks[0].customTitle, "核心对话重命名");
    assert.equal(list1.tasks[0].unread, true);

    // Opening thread clears unread
    await worker.fetch(req(access, `/api/tasks/t-old?repo=${encodeURIComponent(repo)}`, "PATCH", { unread: false }), env);
    const afterRead = await (await worker.fetch(req(access, `/api/tasks/t-old?repo=${encodeURIComponent(repo)}`), env)).json();
    assert.equal(afterRead.unread, false);

    // Archive sets archived=true on summary & TaskRecord while keeping full data
    await worker.fetch(req(access, `/api/tasks/t-old?repo=${encodeURIComponent(repo)}`, "PATCH", { archived: true }), env);
    const listArchived = await (await worker.fetch(req(access, "/api/tasks"), env)).json();
    const archivedItem = listArchived.tasks.find((t) => t.taskId === "t-old");
    assert.equal(archivedItem.archived, true);
    assert.equal(listArchived.tasks.find((t) => t.taskId === "t-new").archived, false);

    // Restore from Archive keeps original messages & customTitle intact
    await worker.fetch(req(access, `/api/tasks/t-old?repo=${encodeURIComponent(repo)}`, "PATCH", { archived: false }), env);
    const restoredTask = await (await worker.fetch(req(access, `/api/tasks/t-old?repo=${encodeURIComponent(repo)}`), env)).json();
    assert.equal(restoredTask.archived, false);
    assert.equal(restoredTask.customTitle, "核心对话重命名");
    assert.equal(restoredTask.messages.length, 2);
    assert.equal(restoredTask.messages[1].content, "完整保留的正文");

    // Validation rejects empty patch
    const badPatch = await worker.fetch(
      req(access, `/api/tasks/t-old?repo=${encodeURIComponent(repo)}`, "PATCH", {}),
      env
    );
    assert.equal(badPatch.status, 400);
  } finally {
    restore();
  }
});

test("Move to Group moves DELIVERED and CHAT tasks across repos, syncs audit & index, and allows moving back", async () => {
  const access = await makeAccessFixture();
  const { env } = makeEnv(access);
  const repoA = "tianxin1300/openmanus-v2";
  const repoB = "tianxin1300/other-repo";
  const restore = withFetch(access, (u) => { throw new Error("unexpected_fetch:" + u); });
  try {
    await seedTask(env, {
      taskId: "t-done",
      repo: repoA,
      userId: "user-menu",
      correlationId: "corr-move-1",
      status: "DELIVERED",
      threadType: "work",
      instruction: "已完成任务移动测试",
      customTitle: "移动标题",
      pinned: true,
      branch: "fix/move-me",
      pr: { number: 35, url: "https://github.com/tianxin1300/openmanus-v2/pull/35", merged: true },
      messages: [{ role: "user", content: "修改" }, { role: "assistant", content: "完成" }],
      createdAt: "2026-12-22T01:00:00.000Z",
      updatedAt: "2026-12-22T01:05:00.000Z",
    });

    // Reject moving to non-allowlisted repo or same repo
    const denyMove = await worker.fetch(
      req(access, `/api/tasks/t-done/move?repo=${encodeURIComponent(repoA)}`, "POST", { targetRepo: "evil/repo" }),
      env
    );
    assert.equal(denyMove.status, 403);
    const sameMove = await worker.fetch(
      req(access, `/api/tasks/t-done/move?repo=${encodeURIComponent(repoA)}`, "POST", { targetRepo: repoA }),
      env
    );
    assert.equal(sameMove.status, 400);

    // Move A -> B
    const moveRes = await worker.fetch(
      req(access, `/api/tasks/t-done/move?repo=${encodeURIComponent(repoA)}`, "POST", { targetRepo: repoB }),
      env
    );
    assert.equal(moveRes.status, 200);
    const movedBody = await moveRes.json();
    assert.equal(movedBody.moved, true);
    assert.equal(movedBody.repo, repoB);
    assert.equal(movedBody.task.customTitle, "移动标题");
    assert.equal(movedBody.task.pinned, true);

    const listA = await (await worker.fetch(req(access, `/api/tasks?repo=${encodeURIComponent(repoA)}`), env)).json();
    const listB = await (await worker.fetch(req(access, `/api/tasks?repo=${encodeURIComponent(repoB)}`), env)).json();
    assert.equal(listA.tasks.length, 0);
    assert.deepEqual(listB.tasks.map((t) => t.taskId), ["t-done"]);

    const logsB = await (await worker.fetch(req(access, `/api/tasks/t-done/logs?repo=${encodeURIComponent(repoB)}`), env)).json();
    assert.ok(logsB.logs.some((ev) => ev.type === "task.moved" && ev.payload.fromRepo === repoA && ev.payload.toRepo === repoB));

    // Move back B -> A cleanly without 409 conflict
    const moveBack = await worker.fetch(
      req(access, `/api/tasks/t-done/move?repo=${encodeURIComponent(repoB)}`, "POST", { targetRepo: repoA }),
      env
    );
    assert.equal(moveBack.status, 200);
    const allAfter = await (await worker.fetch(req(access, "/api/tasks"), env)).json();
    assert.equal(allAfter.tasks.length, 1);
    assert.equal(allAfter.tasks[0].repo, repoA);
  } finally {
    restore();
  }
});

test("Copy helper formats full multi-turn conversation transcript", () => {
  const transcript = formatThreadTranscript({
    taskId: "t-copy",
    customTitle: "标题一",
    repo: "tianxin1300/openmanus-v2",
    branch: "feat/menu",
    pr: { number: 36, url: "https://github.com/tianxin1300/openmanus-v2/pull/36" },
    messages: [
      { role: "user", content: "第一轮提问" },
      { role: "assistant", content: "第一轮回答" },
      { role: "user", content: "第二轮追问" },
      { role: "assistant", content: "第二轮回答" },
    ],
  });
  assert.match(transcript, /^# 标题一/);
  assert.match(transcript, /Repo: tianxin1300\/openmanus-v2 \(feat\/menu\)/);
  assert.match(transcript, /PR: https:\/\/github\.com\/tianxin1300\/openmanus-v2\/pull\/36/);
  assert.match(transcript, /User:\n第一轮提问/);
  assert.match(transcript, /Assistant:\n第一轮回答/);
  assert.match(transcript, /User:\n第二轮追问/);
  assert.match(transcript, /Assistant:\n第二轮回答/);
});

test("GET /api/tasks/:id/plugins returns real repository, MCP, and Cloudflare deployment state without fake data", async () => {
  const access = await makeAccessFixture();
  const repo = "tianxin1300/openmanus-v2";
  const mcpStub = {
    fetch: async (_req) => {
      const body = await _req.json();
      if (body.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "get_branch" }, { name: "list_prs" }] } });
      }
      if (body.params?.name === "get_branch") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ name: "feat/menu", commit: { sha: "abcdef1234567890abcdef1234567890abcdef12" } }) }] } });
      }
      if (body.params?.name === "list_prs") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify([{ number: 36, html_url: "https://github.com/tianxin1300/openmanus-v2/pull/36", head: { ref: "feat/menu" } }]) }] } });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
    },
  };
  const { env } = makeEnv(access, {
    MCP_DISPATCH_TOKEN: "secret-mcp-token",
    MY_GITHUB_MCP: mcpStub,
    CLOUDFLARE_API_TOKEN: "secret-cf-token",
    CF_ACCOUNT_ID: "acct-12345",
    CF_WORKER_NAME: "openmanus-v2",
  });
  const restore = withFetch(access, (u) => {
    if (u.includes("api.cloudflare.com/client/v4/accounts/acct-12345/workers/scripts/openmanus-v2/deployments")) {
      return Response.json({
        success: true,
        result: {
          deployments: [
            { id: "dep-1", created_on: "2026-12-23T06:00:00Z", source: "api", versions: [{ version_id: "ver-latest-999", percentage: 100 }] },
            { id: "dep-0", created_on: "2026-12-22T12:00:00Z", source: "wrangler", versions: [{ version_id: "ver-prev-888", percentage: 100 }] },
          ],
        },
      });
    }
    throw new Error("unexpected_fetch:" + u);
  });
  try {
    await seedTask(env, {
      taskId: "t-plug",
      repo,
      userId: "user-menu",
      correlationId: "c-plug",
      status: "AWAITING_APPROVAL",
      threadType: "work",
      instruction: "检查外接状态",
      branch: "feat/menu",
      headSha: "1111111111111111111111111111111111111111",
      pr: { number: 36, url: "https://github.com/tianxin1300/openmanus-v2/pull/36" },
      createdAt: "2026-12-23T05:00:00.000Z",
      updatedAt: "2026-12-23T05:10:00.000Z",
    });

    const res = await worker.fetch(req(access, `/api/tasks/t-plug/plugins?repo=${encodeURIComponent(repo)}`), env);
    assert.equal(res.status, 200, await res.clone().text());
    const data = await res.json();
    assert.equal(data.repository.name, repo);
    assert.equal(data.repository.branch, "feat/menu");
    assert.equal(data.repository.branchHeadSha, "abcdef1234567890abcdef1234567890abcdef12");
    assert.equal(data.repository.pr.state, "open");
    assert.equal(data.repository.pr.number, 36);
    assert.equal(data.deployment.target, "openmanus-v2");
    assert.equal(data.deployment.latestVersionId, "ver-latest-999");
    assert.equal(data.deployment.latestDeployedAt, "2026-12-23T06:00:00Z");
    assert.equal(data.deployment.deployments.length, 2);
    assert.equal(data.mcp.connected, true);
    assert.equal(data.mcp.toolCount, 2);
    assert.ok(!JSON.stringify(data).includes("secret-cf-token"));
    assert.ok(!JSON.stringify(data).includes("secret-mcp-token"));

    // Without CF secrets, deployment returns null versionId and empty history (no fake placeholders)
    const bare = makeEnv(access);
    await seedTask(bare.env, {
      taskId: "t-bare",
      repo,
      userId: "user-menu",
      correlationId: "c-bare",
      status: "CHAT",
      threadType: "chat",
      instruction: "无部署凭证",
      createdAt: "2026-12-23T05:00:00.000Z",
      updatedAt: "2026-12-23T05:00:00.000Z",
    });
    const bareRes = await (await worker.fetch(req(access, `/api/tasks/t-bare/plugins?repo=${encodeURIComponent(repo)}`), bare.env)).json();
    assert.equal(bareRes.deployment.latestVersionId, null);
    assert.deepEqual(bareRes.deployment.deployments, []);
    assert.equal(bareRes.mcp.connected, false);
  } finally {
    restore();
  }
});

test("Frontend menu matches IMG_2796 triggers, bilingual i18n labels, delete entry, divider-free top stack, and archived recovery entry", async () => {
  const html = await readFile(new URL("../../frontend/index.html", import.meta.url), "utf8");
  const css = await readFile(new URL("../../frontend/styles/app.css", import.meta.url), "utf8");
  const sheetJs = await readFile(new URL("../../frontend/js/item-sheet.mjs", import.meta.url), "utf8");
  const homeJs = await readFile(new URL("../../frontend/js/home.mjs", import.meta.url), "utf8");
  const appJs = await readFile(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");

  assert.match(html, /id="chat-more-btn"/);
  assert.match(html, /id="item-sheet"/);
  assert.match(appJs, /#chat-more-btn/);
  assert.match(homeJs, /conv-more-btn/);
  assert.match(homeJs, /home-archived-entry/);
  assert.match(homeJs, /unread-dot/);

  const i18nJs = await readFile(new URL("../../frontend/js/i18n.mjs", import.meta.url), "utf8");
  for (const key of ["menuRename", "menuPin", "menuUnpin", "menuMarkUnread", "menuMarkRead", "menuArchive", "menuUnarchive", "menuMoveToGroup", "menuCopy", "menuPlugins", "menuDelete"]) {
    assert.ok(sheetJs.includes('t("' + key + '")'), "missing i18n call " + key);
    assert.ok(i18nJs.includes(key + ":"), "missing i18n key " + key);
  }
  assert.ok(sheetJs.includes("renderDeleteConfirm"), "missing delete confirm dialog");
  assert.ok(sheetJs.includes("danger: true"), "missing danger style flag on delete row");
  assert.match(css, /\.item-menu-row\s*\{[^}]*border:\s*0;[^}]*min-height:\s*48px/is);
  assert.match(css, /\.item-menu-divider\s*\{[^}]*height:\s*1px;[^}]*background:\s*var\(--hairline\)/is);
});
