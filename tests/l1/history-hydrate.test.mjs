import test from "node:test";
import assert from "node:assert/strict";
import { createWorkSummary, formatWorkSummaryText, applyTaskSummary, groupEventsByTurn, LEGACY_TURN_ID } from "../../frontend/js/task-panel.mjs";

class FakeEventSource {
  static all = [];
  constructor(url) { this.url = url; this.listeners = {}; this.closed = false; FakeEventSource.all.push(this); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  emit(type, data) { this.listeners[type]?.({ data: JSON.stringify(data) }); }
  close() { this.closed = true; }
}
const makeWs = (api = { taskEventsUrl: (id, repo, after = 0) => "/e/" + id + "?repo=" + repo + (after ? "&after=" + after : "") }) =>
  createWorkSummary({ api, EventSourceImpl: FakeEventSource });
const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.parse("2026-12-20T10:00:00.000Z"); // old conversation, days before "now"

test("hydrate freezes old turns: duration pinned to last event, never grows with now", () => {
  const ws = makeWs();
  const events = [
    { seq: 1, type: "tool.call.started", at: iso(T0), data: { toolCallId: "tc-1", tool: "workspace_exec", commands: ["git status"], turnId: "turn-1" } },
    { seq: 2, type: "tool.call.finished", at: iso(T0 + 30000), data: { toolCallId: "tc-1", tool: "workspace_exec", ok: true, durationMs: 30000, turnId: "turn-1" } },
    // Left in_progress in the log (crash / lost finish): freeze closes it.
    { seq: 3, type: "command.started", at: iso(T0 + 40000), data: { toolCallId: "tc-2", index: 0, command: "npm test", turnId: "turn-1" } },
    { seq: 4, type: "tool.call.started", at: iso(T0 + 3600000), data: { toolCallId: "tc-3", tool: "read_file", args: JSON.stringify({ path: "README.md" }), turnId: "turn-2" } },
    { seq: 5, type: "tool.call.finished", at: iso(T0 + 3605000), data: { toolCallId: "tc-3", tool: "read_file", ok: true, durationMs: 5000, turnId: "turn-2" } },
  ];
  const messages = [
    { role: "user", content: "a", at: iso(T0 - 1000), turnId: "turn-1" },
    { role: "assistant", content: "b", at: iso(T0 + 45000), turnId: "turn-1" },
    { role: "user", content: "c", at: iso(T0 + 3599000), turnId: "turn-2" },
    { role: "assistant", content: "d", at: iso(T0 + 3606000), turnId: "turn-2" },
  ];
  const result = ws.hydrate("chat-old", events, messages, { repo: "o/r" });
  assert.deepEqual(result.turnIds, ["turn-1", "turn-2"]);
  assert.equal(result.legacyTurnId, "");
  assert.equal(result.lastSeq, 5);
  assert.equal(ws.lastSeq("chat-old"), 5, "watermark covers the replayed log");
  assert.equal(ws.currentTurnId("chat-old"), "turn-2", "latest historical turn is current until a new send");

  const turn1 = ws.state("chat-old", "turn-1");
  assert.equal(turn1.frozen, true);
  assert.equal(turn1.finishedAt, iso(T0 + 40000), "finishedAt is the last event, not now");
  assert.equal(turn1.turnFinishedAt, T0 + 40000);
  assert.equal(turn1.steps.some((s) => s.status === "in_progress"), false, "in_progress steps are closed out");
  const labelAtOpen = formatWorkSummaryText(turn1, T0 + 86400000).label;
  const labelMuchLater = formatWorkSummaryText(turn1, T0 + 251 * 60000 + 86400000).label;
  assert.equal(labelAtOpen, "工作了40秒");
  assert.equal(labelMuchLater, labelAtOpen, "frozen duration does not grow with now");
  assert.equal(formatWorkSummaryText(turn1, Date.now()).running, false);
  assert.equal(formatWorkSummaryText(ws.state("chat-old", "turn-2"), Date.now()).label, "工作了5秒");

  // Task summary (cumulative diff / fresh updatedAt) must not unfreeze
  // or extend a historical row, nor hang diffStats on it.
  applyTaskSummary(turn1, { status: "CHAT", chatTurnState: "done", updatedAt: iso(Date.now()), additions: 999, deletions: 1 });
  assert.equal(turn1.frozen, true);
  assert.equal(turn1.finishedAt, iso(T0 + 40000));
  assert.equal(turn1.diffStats, null, "diffStats only hangs on the current turn");
  assert.equal(formatWorkSummaryText(turn1, Date.now()).label, "工作了40秒");
});

test("legacy bucket: turn-less unattributable history is labelled, never timed", () => {
  const ws = makeWs();
  const events = [
    { seq: 1, type: "command.started", at: iso(T0), data: { toolCallId: "old-1", index: 0, command: "git log" } },
    { seq: 2, type: "command.finished", at: iso(T0 + 2000), data: { toolCallId: "old-1", index: 0, exitCode: 0, durationMs: 2000 } },
    { seq: 3, type: "tool.call.started", at: iso(T0 + 7200000), data: { toolCallId: "old-2", tool: "search_code", args: JSON.stringify({ query: "x" }) } },
    { seq: 4, type: "tool.call.finished", at: iso(T0 + 7203000), data: { toolCallId: "old-2", tool: "search_code", ok: true, durationMs: 3000 } },
  ];
  // Messages carry no turnId/at windows (pre-turnId conversation).
  const result = ws.hydrate("chat-legacy", events, [{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }], { repo: "o/r" });
  assert.equal(result.legacyTurnId, LEGACY_TURN_ID);
  assert.deepEqual(result.turnIds, [LEGACY_TURN_ID]);
  const legacy = ws.state("chat-legacy", LEGACY_TURN_ID);
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.frozen, true);
  assert.equal(legacy.steps.filter((s) => s.toolCallId).length, 2);
  const info = formatWorkSummaryText(legacy, Date.now());
  assert.equal(info.label, "历史记录 · 2 个动作");
  assert.equal(info.running, false);
  assert.equal(info.diffText, "");
  assert.equal(formatWorkSummaryText(legacy, Date.now() + 251 * 60000).label, info.label, "no timer on the legacy bucket");
});

test("attribution chain: toolCallId owner, then message window, then legacy", () => {
  const messages = [
    { role: "user", content: "a", at: iso(T0), turnId: "turn-1" },
    { role: "assistant", content: "b", at: iso(T0 + 60000), turnId: "turn-1" },
  ];
  const events = [
    { seq: 1, type: "tool.call.started", at: iso(T0 + 1000), data: { toolCallId: "tc-1", tool: "workspace_exec", commands: ["ls"], turnId: "turn-1" } },
    // Runner batch: no turnId, but tc-1 belongs to turn-1.
    { seq: 2, type: "output", at: iso(T0 + 2000), data: { toolCallId: "tc-1", index: 0, lines: ["file"] } },
    // No turnId, unknown call, inside turn-1's message window.
    { seq: 3, type: "command.started", at: iso(T0 + 30000), data: { toolCallId: "tc-x", index: 0, command: "pwd" } },
    // No turnId, unknown call, far outside every window -> legacy.
    { seq: 4, type: "command.started", at: iso(T0 + 86400000), data: { toolCallId: "tc-y", index: 0, command: "whoami" } },
  ];
  const groups = groupEventsByTurn(events, messages);
  assert.deepEqual(groups.get("turn-1").map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(groups.get(LEGACY_TURN_ID).map((e) => e.seq), [4]);
  const ws = makeWs();
  ws.hydrate("chat-attr", events, messages, { repo: "o/r" });
  assert.equal(ws.state("chat-attr", "turn-1").steps.length, 2);
  assert.equal(ws.state("chat-attr", LEGACY_TURN_ID).steps.length, 1);
});

test("replayed turn-less old events never pollute the new turn's timer", () => {
  const ws = makeWs();
  const oldEvents = [
    { seq: 1, type: "command.started", at: iso(T0), data: { toolCallId: "old-1", index: 0, command: "git log" } },
    { seq: 2, type: "command.finished", at: iso(T0 + 251 * 60000), data: { toolCallId: "old-1", index: 0, exitCode: 0 } },
  ];
  ws.hydrate("chat-replay", oldEvents, [], { repo: "o/r" });
  const sendAt = Date.now();
  ws.resetTurn("chat-replay", { turnId: "turn-new", startedAt: sendAt });
  ws.track({ taskId: "chat-replay", repo: "o/r", status: "RUNNING", chatTurnState: "executing", turnId: "turn-new" }, { subscribe: false });
  // Full-log replay after the send (the old after=0 path): seq dedupe
  // drops the originals, and even a fresh-seq copy of an old turn-less
  // event routes to legacy, not into the live turn.
  for (const ev of oldEvents) assert.equal(ws.event("chat-replay", ev, { replay: true }), false);
  assert.equal(ws.event("chat-replay", { seq: 3, type: "command.started", at: iso(T0), data: { toolCallId: "old-9", index: 0, command: "ancient" } }, { replay: true }), true);
  // A live-delivered but ancient turn-less event is history too.
  assert.equal(ws.event("chat-replay", { seq: 4, type: "command.started", at: iso(T0 + 1000), data: { toolCallId: "old-10", index: 0, command: "ancient 2" } }), true);
  const current = ws.state("chat-replay", "turn-new");
  assert.equal(current.steps.length, 0, "old events never land in the new turn");
  assert.equal(current.turnStartedAt, null, "no client timer origin; server timing anchors later"); assert.equal(current._turnOriginMs, sendAt, "origin guard retained");
  assert.doesNotMatch(formatWorkSummaryText(current, sendAt + 5000).label, /251|分/);
  assert.equal(ws.state("chat-replay", LEGACY_TURN_ID).steps.filter((s) => s.toolCallId).length, 3);
  // Origin insurance: even an event explicitly stamped with the new
  // turnId but timestamped long before it cannot drag the origin back.
  ws.event("chat-replay", { seq: 5, type: "tool.call.started", at: iso(T0), data: { toolCallId: "tc-new", tool: "workspace_exec", commands: ["git branch"], turnId: "turn-new" } });
  assert.equal(current.turnStartedAt, null);
  assert.doesNotMatch(formatWorkSummaryText(current, sendAt + 5000).label, /251|分/);
});

test("new turn stream resumes after the hydrated watermark, not after=0", () => {
  FakeEventSource.all = [];
  const ws = makeWs();
  ws.hydrate("chat-wm", [
    { seq: 41, type: "command.started", at: iso(T0), data: { toolCallId: "a", index: 0, command: "ls", turnId: "turn-1" } },
    { seq: 42, type: "command.finished", at: iso(T0 + 1000), data: { toolCallId: "a", index: 0, exitCode: 0, turnId: "turn-1" } },
  ], [], { repo: "o/r" });
  assert.equal(ws.lastSeq("chat-wm"), 42);
  ws.track({ taskId: "chat-wm", repo: "o/r", status: "RUNNING", turnId: "turn-2" }, { resubscribe: true });
  assert.equal(FakeEventSource.all.at(-1).url, "/e/chat-wm?repo=o/r&after=42");
});

test("loader chat branch hydrates history after restoring messages", async () => {
  const { createConversationSwitch, createConversationLoader } = await import("../../frontend/js/conversation-switch.mjs");
  const node = () => ({ children: [], className: "", setAttribute() {}, append(...kids) { this.children.push(...kids); } });
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: () => node(), createDocumentFragment: () => ({ ...node(), isFragment: true }) };
  try {
    const switcher = createConversationSwitch();
    const container = { children: [], scrollTop: 0, scrollHeight: 0, replaceChildren(...kids) { this.children = kids.flatMap((k) => k.isFragment ? k.children : [k]); }, append(kid) { this.children.push(kid); } };
    const calls = [];
    const task = { taskId: "chat-h", threadType: "chat", status: "CHAT", messages: [{ role: "user", content: "hi", turnId: "turn-1" }, { role: "assistant", content: "yo", turnId: "turn-1" }] };
    const loader = createConversationLoader({
      api: { task: async () => task },
      switcher,
      beginSwitch: (placeholder) => { container.replaceChildren(placeholder); return switcher.begin(); },
      buildMessage: (role, text) => ({ role, text }),
      conversationEl: () => container,
      setThreadState: () => {}, setConversationLoading: () => {}, setRepo: () => {},
      showChatView: () => {}, syncComposerMode: () => {}, syncTopbar: () => {},
      syncThreadBindingBar: () => {}, idleProgress: () => {}, paint: () => {},
      followTask: () => {}, renderApprovalCard: () => {}, notifiedStates: new Set(),
      getSelectedModel: () => ({}), menus: () => ({ renderModelLabel() {} }),
      homeView: () => ({ refresh() {}, patchTaskCache() {} }),
      clearConversation: () => {}, showHomeView: () => {}, setLastDiffData: () => {},
      cache: { read: () => null, sync: () => true },
      stored: { set: () => calls.push("stored"), clear: () => {} },
      hydrateHistory: async (loaded, repo, isCurrent) => {
        calls.push("hydrate:" + loaded.taskId + ":" + repo + ":" + isCurrent() + ":msgs=" + container.children.map((c) => c.text).join(","));
      },
      actions: {
        isChatThread: () => true,
        restoreTaskThread: ({ task: t, addMessage }) => t.messages.forEach((m) => addMessage(m.role, m.content, {})),
        renderConversationLoadError: () => {}, syncThreadUrl: () => {}, showToast: () => {},
      },
    });
    await loader.load("chat-h", "o/r");
    assert.deepEqual(calls, ["hydrate:chat-h:o/r:true:msgs=hi,yo", "stored"],
      "hydrate runs after messages commit, before the stored id write");
  } finally {
    globalThis.document = previousDocument;
  }
});
