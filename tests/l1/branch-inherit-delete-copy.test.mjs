import test from "node:test";
import assert from "node:assert/strict";
import { copyPathWithFallback } from "../../frontend/js/file-viewer-menu.mjs";
import { t } from "../../frontend/js/i18n.mjs";
import { patchFiles, isFileNotFoundError, describeMissingFile } from "../../src/tools/github.mjs";
import { handleChat, startTask } from "../../src/orchestrator/entry.mjs";
import { readRepoFile } from "../../src/orchestrator/tasks.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, getTaskRecord } from "../../src/workflow/task-store.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access", email: "owner@example.com" };
const REPO = "org-a/repo-a";

function makeMemoryStorage() {
  const store = new Map();
  return {
    store,
    get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
    put: async (k, v) => { store.set(k, structuredClone(v)); },
    delete: async (k) => store.delete(k),
    setAlarm: async () => {},
  };
}

function makeTasksBinding(envRef) {
  const instances = new Map();
  const stateOf = (name) => {
    if (!instances.has(name)) {
      const storage = makeMemoryStorage();
      instances.set(name, { storage, instance: new TaskRecord({ storage }, envRef) });
    }
    return instances.get(name);
  };
  return {
    idFromName: (name) => name,
    get: (name) => ({ fetch: (input, init) => stateOf(name).instance.fetch(input instanceof Request ? input : new Request(input, init)) }),
  };
}

function makeAuditBinding() {
  const logs = new Map();
  return {
    idFromName: (name) => name,
    get: (name) => ({
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const path = new URL(req.url).pathname;
        if (!logs.has(name)) logs.set(name, []);
        if (path.endsWith("/append")) { const ev = await req.json(); logs.get(name).push(ev); return Response.json({ ok: true, seq: logs.get(name).length }); }
        if (path.endsWith("/events")) return Response.json({ events: logs.get(name) });
        return Response.json({ ok: true });
      },
    }),
  };
}
function makeEnv(extra = {}) {
  const env = { ...githubAppTestBindings([REPO]), ...extra };
  env.TASKS = makeTasksBinding(env);
  env.AUDIT = makeAuditBinding();
  return env;
}

function makeFakeDoc({ execOk = true } = {}) {
  let created = null;
  return {
    get created() { return created; },
    body: { append() {}, appendChild() {} },
    createElement(tag) {
      created = {
        tag, value: "", style: {}, selected: false, removed: false,
        setAttribute() {}, focus() {}, select() { this.selected = true; },
        setSelectionRange() {}, remove() { this.removed = true; },
      };
      return created;
    },
    execCommand(cmd) { return cmd === "copy" && execOk; },
  };
}

function rpcOk(id, obj) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(obj) }] } }), { status: 200, headers: { "content-type": "application/json" } });
}

test("copyPathWithFallback: succeeds via Clipboard API and reports i18n message", async () => {
  let wrote = "";
  const res = await copyPathWithFallback("src/app.mjs", {
    nav: { clipboard: { writeText: async (v) => { wrote = v; } } },
    doc: makeFakeDoc({ execOk: false }),
  });
  assert.equal(wrote, "src/app.mjs");
  assert.deepEqual(res, { ok: true, method: "clipboard", message: t("fvCopySuccess") });
});

test("copyPathWithFallback: falls back to textarea execCommand when Clipboard rejects", async () => {
  const doc = makeFakeDoc({ execOk: true });
  const res = await copyPathWithFallback("docs/note.md", {
    nav: { clipboard: { writeText: async () => { throw new Error("NotAllowedError"); } } },
    doc,
  });
  assert.equal(doc.created?.tag, "textarea");
  assert.equal(doc.created?.value, "docs/note.md");
  assert.equal(doc.created?.selected, true);
  assert.equal(doc.created?.removed, true);
  assert.deepEqual(res, { ok: true, method: "execCommand", message: t("fvCopySuccess") });
});

test("copyPathWithFallback: returns manual fallback hint when both clipboard and execCommand fail", async () => {
  const doc = makeFakeDoc({ execOk: false });
  const res = await copyPathWithFallback("docs/note.md", {
    nav: { clipboard: { writeText: async () => { throw new Error("blocked"); } } },
    doc,
  });
  assert.deepEqual(res, { ok: false, method: "manual", value: "docs/note.md", message: t("fvCopyFallbackHint") });
});

test("patchFiles action=delete calls MCP delete_file, advances branch, and returns status=deleted", async () => {
  const baseSha = "a".repeat(40);
  const nextSha = "d".repeat(40);
  let branchSha = baseSha;
  let exists = true;
  const calls = [];
  const env = makeEnv({
    MCP_DISPATCH_TOKEN: "test-token",
    MY_GITHUB_MCP: {
      async fetch(req) {
        const rpc = await req.json();
        const { name, arguments: args } = rpc.params;
        calls.push({ name, args });
        if (name === "get_branch") return rpcOk(rpc.id, { name: args.branch, commit: { sha: branchSha } });
        if (name === "get_file") {
          if (!exists) return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "github_read_failed_http_404" }] } }));
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "# old\nhello\n" }] } }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (name === "delete_file") {
          exists = false;
          branchSha = nextSha;
          return rpcOk(rpc.id, { deleted: true, path: args.path });
        }
        return rpcOk(rpc.id, { ok: true });
      },
    },
  });
  const out = await patchFiles(env, REPO, baseSha, "code/task-del1", [{ action: "delete", path: "docs/old.md" }], { user: USER });
  assert.equal(out.headSha, nextSha);
  assert.equal(out.changes.length, 1);
  assert.equal(out.changes[0].status, "deleted");
  assert.equal(out.changes[0].path, "docs/old.md");
  assert.equal(out.changes[0].after, "");
  assert.ok(out.changes[0].before.includes("# old"));
  assert.ok(calls.some((c) => c.name === "delete_file" && c.args.path === "docs/old.md" && c.args.branch === "code/task-del1"));
});

test("isFileNotFoundError and describeMissingFile replace raw 404 with PR branch hint", async () => {
  assert.equal(isFileNotFoundError(new Error("github_read_failed_http_404")), true);
  assert.equal(isFileNotFoundError(new Error("file_not_found:docs/a.md")), true);
  assert.equal(isFileNotFoundError(new Error("timeout")), false);

  const env = makeEnv({
    MCP_DISPATCH_TOKEN: "test-token",
    MY_GITHUB_MCP: {
      async fetch(req) {
        const rpc = await req.json();
        const { name } = rpc.params;
        if (name === "list_prs") return rpcOk(rpc.id, [{ number: 42, head: { ref: "code/task-prev" }, html_url: "https://example.com/pr/42" }]);
        if (name === "list_pr_files") return rpcOk(rpc.id, [{ filename: "docs/draft.md" }]);
        if (name === "get_branch") return rpcOk(rpc.id, { name: "main", commit: { sha: "a".repeat(40) } });
        if (name === "get_file") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "github_read_failed_http_404" }] } }));
        }
        return rpcOk(rpc.id, { ok: true });
      },
    },
  });
  const info = await describeMissingFile(env, REPO, "main", "docs/draft.md", { user: USER });
  assert.equal(info.foundInPullRequest?.number, 42);
  assert.equal(info.foundInPullRequest?.branch, "code/task-prev");
  assert.ok(info.message.includes("PR #42"));
  assert.ok(info.message.includes("code/task-prev"));
  assert.ok(!info.message.includes("github_read_failed_http_404"));

  const url = new URL(`https://v2.example.com/api/repo/file?repo=${encodeURIComponent(REPO)}&ref=main&path=${encodeURIComponent("docs/draft.md")}`);
  const resp = await readRepoFile(url, env, USER);
  assert.equal(resp.status, 404);
  const data = await resp.json();
  assert.equal(data.error, "file_not_found_on_branch");
  assert.ok(data.message.includes("PR #42"));
  assert.ok(!data.message.includes("github_read_failed_http_404"));
});

test("startTask follow-up inherits parent branch and file state instead of branching off main", async () => {
  const env = makeEnv();
  await createTaskRecord(env, {
    taskId: "parent-task-1",
    userId: USER.userId,
    repo: REPO,
    ref: "main",
    branch: "code/task-parent1",
    headSha: "b".repeat(40),
    diff: [{ path: "docs/story.md", status: "added", before: "", after: "# Story\n" }],
    pr: { number: 88, url: "https://example.com/pr/88", merged: false },
    status: "AWAITING_APPROVAL",
    version: 1,
    instruction: "写 story.md",
    messages: [{ role: "user", content: "写 story.md" }],
    attachments: [],
    steps: [],
    correlationId: "corr-1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const res = await startTask("在 story.md 补一段结尾", REPO, env, USER, { provider: "fake", model: "fake-1", complete: async () => JSON.stringify({ steps: [{ id: "update-story", title: "更新 story.md" }] }) }, { parentTaskId: "parent-task-1" });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.ref, "code/task-parent1");
  const child = await getTaskRecord(env, USER.userId, REPO, body.taskId);
  assert.equal(child.inheritBranch, "code/task-parent1");
  assert.equal(child.ref, "code/task-parent1");
  assert.equal(child.inheritHeadSha, "b".repeat(40));
  assert.deepEqual(child.inheritDiff.map((d) => d.path), ["docs/story.md"]);
  assert.equal(child.inheritPr?.number, 88);
});

test("intent boundary: chat and clarify create no branch, PR, or diff", async () => {
  const env = makeEnv({ GROQ_API_KEY: "fixture-" + "l1" });
  const specs = [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: {} } }];
  const rChat = await handleChat(new Request("https://v2.example.com/api/chat", {
    method: "POST",
    body: JSON.stringify({ message: "解释一下 README", repo: REPO }),
    headers: { "content-type": "application/json" },
  }), env, USER, {
    listSpecs: async () => specs,
    provider: { provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" }, async completeDetailed() { return { text: "你好！", tool_calls: [] }; } },
  });
  const dChat = await rChat.json();
  assert.equal(dChat.kind, "chat");
  assert.equal(dChat.task?.branch ?? null, null);
  assert.equal(dChat.task?.pr ?? null, null);
  assert.deepEqual(dChat.task?.diff ?? [], []);

  const rClarify = await handleChat(new Request("https://v2.example.com/api/chat", {
    method: "POST",
    body: JSON.stringify({ message: "优化一下", repo: REPO }),
    headers: { "content-type": "application/json" },
  }), env, USER, {
    listSpecs: async () => specs,
    provider: { provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" }, async completeDetailed() { return { text: "请问你要优化哪个文件？", tool_calls: [] }; } },
  });
  const dClarify = await rClarify.json();
  assert.equal(dClarify.kind, "chat");
  assert.equal(dClarify.task?.branch ?? null, null);
  assert.equal(dClarify.task?.pr ?? null, null);
  assert.match(dClarify.reply, /哪个文件/);
});
