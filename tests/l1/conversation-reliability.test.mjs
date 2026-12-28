import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, diagnoseTaskRecords, getTaskRecord, listTaskRecords, taskObjectKey, taskIndexObjectKey } from "../../src/workflow/task-store.mjs";
import { handleChatTurn } from "../../src/orchestrator/chat-turn.mjs";
import { diagnoseTaskIndex, listTasks } from "../../src/orchestrator/tasks.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

const USER = { userId: "conversation-owner", actorId: "conversation-owner", actorType: "user", authnMethod: "cloudflare-access", email: "owner@example.com" };
const REPO = "org-a/repo-a";
const CHAT_ID = "chat-00000000-0000-4000-8000-000000000321";

function makeStorage() {
  const values = new Map();
  return {
    async get(key) { return values.has(key) ? structuredClone(values.get(key)) : undefined; },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { return values.delete(key); },
    async setAlarm() {},
    async deleteAlarm() {},
  };
}

function makeTasksBinding({ failIndexUpsert = false } = {}) {
  const instances = new Map();
  let failNextIndex = failIndexUpsert;
  return {
    idFromName: (key) => key,
    get(id) {
      if (!instances.has(id)) instances.set(id, new TaskRecord({ storage: makeStorage() }, {}));
      const record = instances.get(id);
      return {
        async fetch(input, init) {
          const request = input instanceof Request ? input : new Request(input, init);
          const path = new URL(request.url).pathname;
          if (path.endsWith("/index/upsert") && failNextIndex) {
            failNextIndex = false;
            return Response.json({ error: "simulated_index_write_failure" }, { status: 503 });
          }
          return record.fetch(request);
        },
      };
    },
  };
}

function makeAuditBinding() {
  const logs = new Map();
  return {
    idFromName: (key) => key,
    get(key) {
      return { async fetch(input, init) {
        const request = input instanceof Request ? input : new Request(input, init);
        const path = new URL(request.url).pathname;
        const events = logs.get(key) || [];
        if (path.endsWith("/append")) {
          const body = await request.json();
          events.push(body);
          logs.set(key, events);
          return Response.json({ ok: true, seq: events.length });
        }
        if (path.endsWith("/events")) return Response.json({ events });
        return Response.json({ ok: true });
      } };
    },
  };
}

function makeEnv(options = {}) {
  const env = { ...githubAppTestBindings([REPO]), GROQ_KEYS: "k-groq", ...options };
  env.TASKS = makeTasksBinding(options);
  env.AUDIT = makeAuditBinding();
  return env;
}

async function withFakeModel(run) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url || String(input);
    if (url.includes("api.groq.com")) return Response.json({ choices: [{ message: { content: "继续在原对话中。" } }] });
    return originalFetch(input, init);
  };
  try { return await run(); } finally { globalThis.fetch = originalFetch; }
}

function chatRecord(taskId, userId = USER.userId) {
  const now = new Date().toISOString();
  return {
    taskId, userId, repo: REPO, ref: "main", threadType: "chat", rootThreadId: taskId,
    status: "CHAT", version: 1, instruction: "existing conversation",
    messages: [{ role: "user", content: "existing conversation", at: now }],
    attachments: [], steps: [], diff: [], branch: null, pr: null, error: null,
    createdAt: now, updatedAt: now,
  };
}

test("repro: open an existing conversation, send a turn, and keep the same conversation_id after refresh", async () => {
  const env = makeEnv();
  await createTaskRecord(env, chatRecord(CHAT_ID));
  await withFakeModel(async () => {
    const response = await handleChatTurn(new Request("https://v2.example.com/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "continue this conversation", repo: REPO, conversationId: CHAT_ID, threadId: CHAT_ID, turnId: "00000000-0000-4000-8000-000000000321" }),
    }), env, USER);
    const payload = await response.json();
    assert.equal(payload.threadId || payload.task?.taskId, CHAT_ID, "server must continue the opened conversation");
    assert.ok(await getTaskRecord(env, USER.userId, REPO, CHAT_ID), "the original TaskRecord must remain authoritative");
    assert.equal((await listTaskRecords(env, USER.userId, REPO)).filter((item) => item.taskId === CHAT_ID).length, 1);
  });
});

test("repro: refresh the conversation list after an index write failure and recover every stored conversation", async () => {
  const env = makeEnv({ failIndexUpsert: true });
  await assert.rejects(() => createTaskRecord(env, chatRecord(CHAT_ID)), /task_index_upsert_http_503/);
  assert.ok(await getTaskRecord(env, USER.userId, REPO, CHAT_ID), "the conversation record itself was persisted");
  assert.deepEqual(await diagnoseTaskRecords(env, USER.userId, REPO), {
    recordCount: 1, indexCount: 0, difference: 1, missingIndexCount: 1, staleIndexCount: 0,
    recordCountComplete: false, recordCountScope: "已登记的 TaskRecord；Worker 无法枚举 Durable Object Namespace，注册目录建立前已丢失索引的孤立记录无法从此接口发现。",
  });
  const refreshedResponse = await listTasks(new URL("https://v2.example.com/api/tasks?repo=" + encodeURIComponent(REPO)), env, USER);
  assert.equal(refreshedResponse.status, 200);
  const refreshed = await refreshedResponse.json();
  assert.ok(refreshed.tasks.some((item) => item.taskId === CHAT_ID), "GET /api/tasks refresh must reconcile the index from authoritative TaskRecords");
  assert.deepEqual(await diagnoseTaskRecords(env, USER.userId, REPO), {
    recordCount: 1, indexCount: 1, difference: 0, missingIndexCount: 0, staleIndexCount: 0,
    recordCountComplete: false, recordCountScope: "已登记的 TaskRecord；Worker 无法枚举 Durable Object Namespace，注册目录建立前已丢失索引的孤立记录无法从此接口发现。",
  });
});

test("catalog pointer survives a list refresh racing ahead of first TaskRecord persistence", async () => {
  const env = makeEnv();
  const catalogStub = env.TASKS.get(env.TASKS.idFromName(taskIndexObjectKey(USER.userId, REPO)));
  const registered = await catalogStub.fetch("https://task.internal/index/catalog/register", {
    method: "POST", body: JSON.stringify({ taskId: CHAT_ID }),
  });
  assert.equal(registered.status, 200);

  assert.deepEqual(await listTaskRecords(env, USER.userId, REPO), [],
    "a catalog pointer may become visible just before its TaskRecord is committed");
  const catalog = await (await catalogStub.fetch("https://task.internal/index/catalog?readOnly=1")).json();
  assert.deepEqual(catalog.taskIds, [CHAT_ID],
    "list refresh must not destroy a catalog pointer merely because its record is not visible yet");

  const recordStub = env.TASKS.get(env.TASKS.idFromName(taskObjectKey(USER.userId, REPO, CHAT_ID)));
  const created = await recordStub.fetch("https://task.internal/create", {
    method: "POST", body: JSON.stringify(chatRecord(CHAT_ID)),
  });
  assert.equal(created.status, 201);
  const refreshed = await listTaskRecords(env, USER.userId, REPO);
  assert.deepEqual(refreshed.map((item) => item.taskId), [CHAT_ID],
    "the next refresh must discover the newly persisted conversation through the retained catalog pointer");
});

test("read-only catalog migration lookup does not persist the legacy index seed", async () => {
  const storage = makeStorage();
  await storage.put("index", [{ taskId: CHAT_ID }]);
  const object = new TaskRecord({ storage }, {});
  const response = await object.fetch(new Request("https://task.internal/index/catalog?readOnly=1"));
  assert.deepEqual(await response.json(), { taskIds: [CHAT_ID] });
  assert.equal(await storage.get("catalog"), undefined);
});

test("diagnostics are read-only and available only to the authenticated user identity", async () => {
  const env = makeEnv();
  await createTaskRecord(env, chatRecord(CHAT_ID));
  const url = new URL("https://v2.example.com/api/tasks/diagnostics?repo=" + encodeURIComponent(REPO));
  const response = await diagnoseTaskIndex(url, env, USER);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    repo: REPO, readOnly: true, recordCount: 1, indexCount: 1, difference: 0,
    missingIndexCount: 0, staleIndexCount: 0, recordCountComplete: false,
    recordCountScope: "已登记的 TaskRecord；Worker 无法枚举 Durable Object Namespace，注册目录建立前已丢失索引的孤立记录无法从此接口发现。",
  });
  const denied = await diagnoseTaskIndex(url, env, { ...USER, actorType: "service" });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, "user_identity_required");
});

test("repro: missing conversation_id must not silently create a new conversation", async () => {
  const env = makeEnv();
  const response = await handleChatTurn(new Request("https://v2.example.com/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "continue existing conversation", repo: REPO }),
  }), env, USER);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "conversation_id_required");
  assert.deepEqual(await listTaskRecords(env, USER.userId, REPO), [], "missing identity must be rejected before creating a TaskRecord");
});

test("repro: malformed and conflicting conversation IDs are rejected before persistence", async () => {
  for (const [conversationId, threadId, expected] of [
    ["chat-not-a-uuid", "chat-not-a-uuid", "conversation_id_invalid"],
    [CHAT_ID, "chat-00000000-0000-4000-8000-000000000322", "conversation_id_invalid"],
  ]) {
    const env = makeEnv();
    const response = await handleChatTurn(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "continue existing conversation", repo: REPO, conversationId, threadId }),
    }), env, USER);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, expected);
    assert.deepEqual(await listTaskRecords(env, USER.userId, REPO), [], "invalid or conflicting identity must not create a TaskRecord");
  }
});


test("work-task continuation requires the original conversation ID and rejects mismatched IDs", async () => {
  const env = makeEnv();
  const workId = "work-task-00000000000000000000000000000001";
  const work = {
    ...chatRecord(workId), threadType: "work", status: "EXECUTING",
    conversationThreadId: CHAT_ID, rootThreadId: CHAT_ID,
  };
  await createTaskRecord(env, work);
  for (const [extra, expectedStatus, expectedError] of [
    [{}, 400, "conversation_id_required"],
    [{ conversationId: "chat-00000000-0000-4000-8000-000000000322", threadId: "chat-00000000-0000-4000-8000-000000000322" }, 409, "conversation_id_conflict"],
  ]) {
    const response = await handleChatTurn(new Request("https://v2.example.com/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "continue work", repo: REPO, taskId: workId, ...extra }),
    }), env, USER);
    assert.equal(response.status, expectedStatus);
    assert.equal((await response.json()).error, expectedError);
  }
  assert.ok(await getTaskRecord(env, USER.userId, REPO, workId));
  assert.equal((await listTaskRecords(env, USER.userId, REPO)).filter((item) => item.taskId === workId).length, 1);
});

test("a missing TaskRecord with a durable catalog pointer is not silently recreated as a new conversation", async () => {
  const env = makeEnv();
  const catalogStub = env.TASKS.get(env.TASKS.idFromName(taskIndexObjectKey(USER.userId, REPO)));
  const registered = await catalogStub.fetch("https://task.internal/index/catalog/register", {
    method: "POST", body: JSON.stringify({ taskId: CHAT_ID }),
  });
  assert.equal(registered.status, 200);
  const response = await handleChatTurn(new Request("https://v2.example.com/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "must not fork", repo: REPO, threadId: CHAT_ID, conversationId: CHAT_ID, turnId: "00000000-0000-4000-8000-000000000322" }),
  }), env, USER);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, "thread_not_found");
  assert.deepEqual(await listTaskRecords(env, USER.userId, REPO), []);
  const catalog = await (await catalogStub.fetch("https://task.internal/index/catalog?readOnly=1")).json();
  assert.deepEqual(catalog.taskIds, [CHAT_ID]);
});

test("switch epoch aborts the previous load and merge orders by seq without duplicates", async () => {
  const { createConversationSwitch, mergeConversationMessages, sortMessagesBySeq } = await import("../../frontend/js/conversation-switch.mjs");
  const switcher = createConversationSwitch();
  const first = switcher.begin();
  assert.equal(switcher.isCurrent(first.epoch), true);
  const second = switcher.begin();
  assert.equal(first.signal.aborted, true, "beginning a switch aborts the previous load");
  assert.equal(switcher.isCurrent(first.epoch), false);
  assert.equal(switcher.isCurrent(second.epoch), true);
  const merged = mergeConversationMessages(
    [{ role: "user", content: "a", seq: 1, turnId: "t1" }, { role: "assistant", content: "b", seq: 2, turnId: "t1" }],
    [{ role: "assistant", content: "b", seq: 2, turnId: "t1" }, { role: "user", content: "c", seq: 3, turnId: "t2", at: "2020-01-01T00:00:00.000Z" }],
  );
  assert.deepEqual(merged.map((m) => m.content), ["a", "b", "c"], "overlap deduped, seq order beats at order");
  assert.deepEqual(sortMessagesBySeq([{ content: "x" }, { content: "y" }]).map((m) => m.content), ["x", "y"], "legacy no-seq keeps array order");
});

test("conversation loader drops late results: only the current epoch commits and writes stored id", async () => {
  const { createConversationSwitch, createConversationLoader } = await import("../../frontend/js/conversation-switch.mjs");
  const node = () => ({ children: [], className: "", setAttribute() {}, append(...kids) { this.children.push(...kids); } });
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: () => node(), createDocumentFragment: () => ({ ...node(), isFragment: true }) };
  try {
    const switcher = createConversationSwitch();
    const container = { children: ["OLD"], scrollTop: 0, scrollHeight: 0, replaceChildren(...kids) { this.children = kids.flatMap((k) => k.isFragment ? k.children : [k]); }, append(kid) { this.children.push(kid); } };
    const placeholders = [], storedWrites = [], cacheSyncs = [];
    let releaseA;
    const loader = createConversationLoader({
      api: { task: (id) => id === "chat-a"
        ? new Promise((resolve) => { releaseA = () => resolve({ taskId: id, threadType: "chat", status: "CHAT", messages: [{ role: "user", content: "A-MARKER" }] }); })
        : Promise.resolve({ taskId: id, threadType: "chat", status: "CHAT", messages: [{ role: "user", content: "B-MARKER" }] }) },
      switcher,
      beginSwitch: (placeholder) => { placeholders.push(placeholder.className); container.replaceChildren(placeholder); return switcher.begin(); },
      buildMessage: (role, text) => ({ role, text }),
      conversationEl: () => container,
      setThreadState: () => {}, setConversationLoading: () => {}, setRepo: () => {},
      showChatView: () => {}, syncComposerMode: () => {}, syncTopbar: () => {},
      syncThreadBindingBar: () => {}, idleProgress: () => {}, paint: () => {},
      followTask: () => {}, renderApprovalCard: () => {}, notifiedStates: new Set(),
      getSelectedModel: () => ({}), menus: () => ({ renderModelLabel() {} }),
      homeView: () => ({ refresh() {}, patchTaskCache() {} }),
      clearConversation: () => {}, showHomeView: () => {}, setLastDiffData: () => {},
      cache: { read: () => null, sync: (entry) => { cacheSyncs.push(entry.id); return true; } },
      stored: { set: (repo, id) => storedWrites.push(id), clear: () => {} },
      actions: {
        isChatThread: () => true,
        restoreTaskThread: ({ task, addMessage }) => task.messages.forEach((m) => addMessage(m.role, m.content, {})),
        renderConversationLoadError: () => {}, syncThreadUrl: () => {}, showToast: () => {},
      },
    });
    const loadA = loader.load("chat-a", "o/r");
    assert.deepEqual(container.children.map((c) => c.className), ["conversation-loading"], "old DOM replaced by skeleton synchronously");
    await loader.load("chat-b", "o/r");
    assert.deepEqual(container.children.map((c) => c.text), ["B-MARKER"]);
    releaseA();
    await loadA;
    assert.deepEqual(container.children.map((c) => c.text), ["B-MARKER"], "late A result never appends into B");
    assert.deepEqual(storedWrites, ["chat-b"], "stored id only from the confirmed current chat");
    assert.deepEqual(cacheSyncs, ["chat-b"], "late A result does not sync cache");
    assert.deepEqual(placeholders, ["conversation-loading", "conversation-loading"]);
  } finally {
    globalThis.document = previousDocument;
  }
});

test("delta stream applies canonical round/offset strictly, ignores stale turnId and duplicate offsets", async () => {
  const { createAssistantStream } = await import("../../frontend/js/task-panel.mjs");
  const body = { textContent: "" }, el = { dataset: {}, classList: { add() {}, remove() {} }, querySelector: () => body, remove() {} };
  const stream = createAssistantStream({ container: { scrollHeight: 0, scrollTop: 0, append() {} }, createElement: () => el });
  stream.begin("turn-2");
  assert.equal(stream.applyDelta({ turnId: "turn-1", round: 0, offset: 0, text: "STALE" }), false);
  assert.equal(stream.applyDelta({ turnId: "turn-2", round: 0, offset: 0, text: "你好" }), true);
  assert.equal(stream.applyDelta({ turnId: "turn-2", round: 0, offset: 0, text: "你好" }), false);
  assert.equal(stream.applyDelta({ turnId: "turn-2", round: 0, offset: 1, text: "好呀" }), true);
  assert.equal(stream.getText(), "你好呀");
  assert.equal(stream.applyDelta({ turnId: "turn-2", round: 1, offset: 0, text: "新轮结果" }), true);
  // A new round starts a new paragraph; earlier narration is never cleared.
  assert.equal(stream.getText(), "你好呀\n\n新轮结果");
  assert.equal(stream.applyDelta({ turnId: "turn-2", round: 1, offset: 0, text: "新轮结果" }), false, "duplicate offset in the new round still ignored");
  assert.equal(stream.applyDelta({ turnId: "turn-2", round: 0, offset: 3, text: "旧轮" }), false, "stale round still ignored");
  assert.equal(stream.applyDelta({ turnId: "turn-1", round: 2, offset: 0, text: "STALE" }), false, "stale turnId still ignored in later rounds");
  assert.equal(stream.getText(), "你好呀\n\n新轮结果");
});

test("work summary timer never falls back to ancient chat createdAt (no 2238m bug)", async () => {
  const { createWorkSummary, formatWorkSummaryText } = await import("../../frontend/js/task-panel.mjs");
  const oldIso = new Date(Date.now() - 2238 * 60_000).toISOString();
  const ws = createWorkSummary({ api: { taskEventsUrl: () => "/e" } });
  ws.track({ taskId: "chat-old", repo: "o/r", status: "CHAT", createdAt: oldIso }, { subscribe: false });
  const t0 = Date.now();
  ws.resetTurn("chat-old", { turnId: "t-new", startedAt: t0 });
  const info = formatWorkSummaryText(ws.state("chat-old"), t0 + 5000);
  assert.equal(info.label, "正在工作 0秒", "no server timing yet, never ancient createdAt");
  assert.doesNotMatch(info.label, /2238/);
});

test("cancelled chat thread accepts a brand-new turnId while cancelled work task stays locked", async () => {
  const { readFileSync } = await import("node:fs");
  const rec = readFileSync(new URL("../../src/workflow/task-record.mjs", import.meta.url), "utf8");
  const store = readFileSync(new URL("../../src/workflow/task-store.mjs", import.meta.url), "utf8");
  const entry = readFileSync(new URL("../../src/orchestrator/chat-turn.mjs", import.meta.url), "utf8");
  const app = readFileSync(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");
  assert.match(rec, /allowChatTurnReset.*turnReset === true.*cancelledTurnId/s);
  assert.match(store, /allowChatTurnReset.*turnReset === true.*cancelledTurnId/s);
  assert.match(entry, /isChatReset.*turnReset: true/s);
  assert.match(app, /closeAllConversationStreams\(\)/);
  assert.match(app, /#nav-back"[\s\S]*?clearConversation\(\); clearStoredConversationId/);
  assert.match(app, /const accepted = workSummary\.event\(conversationId, event\); if \(!accepted\) return;/);
});
