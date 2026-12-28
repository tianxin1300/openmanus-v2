import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

function makeEl(tag) {
  const el = {
    tag, tagName: String(tag).toUpperCase(), className: "", children: [], dataset: {},
    _text: "", listeners: {},
    classList: { add() {}, remove() {}, toggle() { return false; }, contains: () => false },
    setAttribute() {}, addEventListener(k, fn) { this.listeners[k] = fn; },
    append(...n) { for (const c of n) { c.parentElement = this; this.children.push(c); } },
    replaceChildren(...n) { this.children = [...n]; },
    querySelector(sel) {
      const cls = sel.replace(/^\./, "");
      const walk = (node) => {
        for (const c of node.children || []) {
          if (String(c.className || "").split(" ").includes(cls)) return c;
          const hit = walk(c); if (hit) return hit;
        }
        return null;
      };
      return walk(this);
    },
  };
  Object.defineProperty(el, "textContent", {
    get() { return this._text + this.children.map((c) => c.textContent || "").join(""); },
    set(v) { this._text = String(v ?? ""); this.children = []; },
  });
  return el;
}

test("replay render equals live render: table parsed via createMessageElement (12:53)", async () => {
  const { createMessageElement } = await import("../../frontend/js/messages.mjs");
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: makeEl, createTextNode: (t) => { const n = makeEl("#text"); n._text = String(t); return n; } };
  try {
    const text = "| 文件 | 说明 |\n| --- | --- |\n| a.md | 甲 |\n| b.md | 乙 |";
    // Live final and refresh-replay both construct through
    // createMessageElement; neither may show bare pipe markdown.
    for (const meta of [{ turnId: "t1" }, { turnId: "t1", restored: true }]) {
      const el = createMessageElement({ role: "assistant", text, meta });
      const body = el.querySelector(".msg-body");
      const tables = body.children.filter((c) => c.tag === "table");
      assert.equal(tables.length, 1, "table element rendered");
      assert.ok(!body.textContent.includes("| ---"), "no bare separator row");
      assert.ok(body.textContent.includes("a.md"));
    }
  } finally { globalThis.document = prevDoc; }
});

test("approval card renders on every result kind and on the requested event (12:56)", async () => {
  const app = await read("../../frontend/js/app.mjs");
  assert.match(app, /tool\.approval\.requested[\s\S]{0,160}renderApprovalCard\(event\.data\.approvalCard/);
  const running = app.slice(app.indexOf('result.kind === "queued"'), app.indexOf('result.kind === "chat"'));
  assert.match(running, /renderApprovalCard\(result\.approvalCard/, "running_clarify branch renders the card");
  const sw = await read("../../frontend/js/conversation-switch.mjs");
  assert.equal((sw.match(/renderApprovalCard\(pendingCard/g) || []).length, 2, "refresh renders pending card on chat and task paths");
});

test("approval summary says not-yet-executed (invariant 4)", async () => {
  const { buildApprovalCard } = await import("../../src/orchestrator/approval-card.mjs");
  const card = buildApprovalCard({
    toolName: "create_file", repo: "tianxin1300/openmanus-v2", branch: "code/task-aa6bc754a07e",
    args: { path: "docs/retest-1228.md", content: "x" },
    fileWrites: [{ path: "docs/retest-1228.md", content: "x" }],
    pendingAction: { actionId: "a1", knownParams: {} },
  });
  assert.match(card.summary, /我准备创建文件 `docs\/retest-1228\.md`/); assert.match(card.summary, /批准后会怎样/); assert.doesNotMatch(card.summary, /回读|workspace_exec/);
});

test("dispatch_workflow model surface only allows workspace-runner.yml", async () => {
  const { mountMcpTools } = await import("../../src/tools/mcp-catalog.mjs");
  const mounted = await mountMcpTools({}, { listSpecs: async () => [{
    name: "dispatch_workflow", description: "Dispatch an allowlisted workflow (workspace-runner.yml, git-ops-runner.yml, ci.yml)",
    inputSchema: { type: "object", properties: { target_workflow: { type: "string", pattern: "^[A-Za-z0-9._-]+\\.ya?ml$" } } },
  }] });
  const spec = mounted.toolMap.get("dispatch_workflow");
  assert.deepEqual(spec.inputSchema.properties.target_workflow.enum, ["workspace-runner.yml"]);
  assert.ok(!/ci\.yml|git-ops/.test(spec.description), "description does not advertise deploy/rollback");
  const loop = await read("../../src/orchestrator/tool-loop.mjs");
  assert.match(loop, /dispatch_target_not_model_reachable/, "server rejects non-workspace targets even if model sends them");
});

test("workbench dead path deleted", async () => {
  const worker = await read("../../integrations/my-github-mcp/worker.js");
  assert.ok(!/workbench/i.test(worker), "no workbench references remain");
});

test("sanitizeEvent keeps approvalCard as object (12:56 root cause)", async () => {
  const { sanitizeEvent } = await import("../../src/workflow/task-events.mjs");
  const card = { status: "pending", branch: "code/task-aa6bc754a07e", actionId: "a1" };
  for (const type of ["tool.approval.requested", "chat.turn.finished"]) {
    const ev = sanitizeEvent({ type, data: { turnId: "t", state: "awaiting_approval", reply: "等待批准", approvalCard: card } });
    assert.equal(typeof ev.data.approvalCard, "object");
    assert.equal(ev.data.approvalCard.status, "pending");
    assert.equal(ev.data.approvalCard.branch, "code/task-aa6bc754a07e");
  }
});
