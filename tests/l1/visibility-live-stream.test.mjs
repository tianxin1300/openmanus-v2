// 12:25 visibility death: execution passed, nothing was visible.
// The frontend opens its EventSource BEFORE the enqueue POST; the
// previous turn was already done, so streamFinished ended the stream
// at open and every intermediate event was published to nobody.
// Only 1.5s polling remained, delivering the final reply whole.
import test from "node:test";
import assert from "node:assert/strict";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createChatTurnWaiter } from "../../frontend/js/api.mjs";
import { createAssistantStream } from "../../frontend/js/assistant-stream.mjs";
import { createTaskState, reduceTaskEvent, formatWorkSummaryText } from "../../frontend/js/task-panel.mjs";

function memoryStorage() {
  const values = new Map();
  return {
    values,
    async get(name) { return values.has(name) ? structuredClone(values.get(name)) : undefined; },
    async put(name, value) { values.set(name, structuredClone(value)); },
    async delete(name) { values.delete(name); },
    async setAlarm() {}, async deleteAlarm() {},
  };
}

function collect(reader) {
  const decoder = new TextDecoder();
  const state = { text: "", done: false };
  (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) state.text += decoder.decode(value);
      }
    } catch {}
    state.done = true;
  })();
  state.until = async (needle, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!state.text.includes(needle) && !state.done && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return state.text;
  };
  return state;
}

test("铁律四/六 live stream opened before enqueue survives a done previous turn and delivers intermediate events", async () => {
  const record = new TaskRecord({ storage: memoryStorage() }, null);
  await record.state.storage.put("task", {
    taskId: "chat-vis", userId: "user-1", repo: "tianxin1300/openmanus-v2",
    status: "CHAT", chatTurn: { turnId: "old-turn", state: "done" }, messages: [],
  });
  // Non-live replay still ends at once for a finished conversation.
  const replay = record.openStream(0, false);
  const replayText = await collect(replay.body.getReader()).until("event: end");
  assert.match(replayText, /event: end/);
  // Live subscription (frontend waiter shape): must NOT end at open.
  const live = record.openStream(0, true);
  const collected = collect(live.body.getReader());
  const early = await collected.until("event: end", 300);
  assert.doesNotMatch(early, /event: end/, "live stream must not end before the turn is enqueued");
  await record.publish([{ type: "turn.stage", data: { turnId: "new-turn", stage: "queued", label: "已入队，正在启动" } }]);
  await record.publish([{ type: "tool.call.started", data: { turnId: "new-turn", toolCallId: "c1", tool: "get_file", args: "{\"path\":\"docs/INVARIANTS.md\"}" } }]);
  const mid = await collected.until("tool.call.started");
  assert.match(mid, /turn\.stage/);
  assert.match(mid, /tool\.call\.started/);
  await record.publish([{ type: "chat.turn.finished", data: { turnId: "new-turn", state: "done", reply: "汇总" } }]);
  const tail = await collected.until("event: end");
  assert.match(tail, /chat\.turn\.finished/);
  assert.match(tail, /event: end/, "live stream ends on the published finish");
});

test("铁律四 waiter subscribes live=1 and reconnects when the stream ends before settle", async () => {
  const urls = [];
  const sources = [];
  class FakeSource {
    constructor(url) { urls.push(url); this.listeners = {}; sources.push(this); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    close() {}
    emit(type, data) { this.listeners[type]?.({ data: JSON.stringify(data) }); }
  }
  const events = [];
  const waiter = createChatTurnWaiter({
    repo: "tianxin1300/openmanus-v2", threadId: "chat-vis", turnId: "new-turn",
    onStreamEvent: (e) => events.push(e.type), EventSourceImpl: FakeSource,
    reconnectBaseMs: 1, pollMs: 60000,
    fetchTask: async () => null,
  });
  waiter.open();
  assert.match(urls[0], /live=1/);
  sources[0].listeners.end();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sources.length, 2, "end before settle reconnects instead of dying silently");
  const waiting = waiter.wait({ kind: "queued_task", threadId: "chat-vis", taskId: "chat-vis", turnId: "new-turn" });
  sources[1].emit("task", { seq: 1, type: "turn.stage", data: { turnId: "new-turn", stage: "queued" } });
  sources[1].emit("task", { seq: 2, type: "chat.turn.finished", data: { turnId: "new-turn", state: "done", reply: "汇总" } });
  const result = await waiting;
  assert.equal(result.reply, "汇总");
  assert.deepEqual(events, ["turn.stage", "chat.turn.finished"]);
  waiter.close();
});

test("铁律九 pending row appears at send and is replaced by streamed text", () => {
  const appended = [];
  const body = { textContent: "", classList: { add() {}, remove() {} } };
  const bubble = {
    dataset: {}, classList: { add() {}, remove() {} },
    querySelector: () => body, remove() { this.removed = true; },
  };
  const container = { append: (el) => appended.push(el), querySelector: () => null, scrollTop: 0, scrollHeight: 10 };
  const stream = createAssistantStream({
    container,
    createElement: () => bubble,
  });
  stream.begin("turn-1");
  assert.equal(appended.length, 1, "pending bubble exists immediately at send");
  assert.match(body.textContent, /正在思考/);
  stream.applyDelta({ text: "好，我逐个读。", turnId: "turn-1", round: 0, offset: 0 });
  assert.equal(body.textContent, "好，我逐个读。");
  stream.finish();
  assert.equal(bubble.removed, true);
});

test("铁律四 stage-only turn renders a running summary line before any tool row", () => {
  const state = createTaskState({ taskId: "chat-vis", repo: "r", turnId: "new-turn", status: "RUNNING", chatTurnState: "planning" });
  state.turnStartedAt = Date.now() - 3000;
  reduceTaskEvent(state, { seq: 1, type: "turn.stage", at: new Date().toISOString(), data: { turnId: "new-turn", stage: "queued", label: "已入队，正在启动" } });
  assert.equal(state.stage, "已入队，正在启动");
  assert.match(formatWorkSummaryText(state).label, /^正在工作 \d+秒 · 已入队/);
  reduceTaskEvent(state, { seq: 2, type: "tool.call.started", at: new Date().toISOString(), data: { turnId: "new-turn", toolCallId: "c1", tool: "get_file", args: "{\"path\":\"docs/INVARIANTS.md\"}" } });
  assert.equal(state.steps.at(-1).title, "get_file · docs/INVARIANTS.md");
  reduceTaskEvent(state, { seq: 3, type: "chat.turn.finished", at: new Date().toISOString(), data: { turnId: "new-turn", state: "done" } });
  assert.match(formatWorkSummaryText(state).label, /^工作了\d+秒$/);
});
