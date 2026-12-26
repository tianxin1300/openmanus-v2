import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";

import { buildPullRequestBody, deriveAuthoritativePrState, sanitizeTaskPrTruth } from "../../src/orchestrator/pr-state.mjs";
import { parseApprovedFiles, checkPrFileList } from "../../scripts/check-ci-gates.mjs";
import { registerRunnerClaim } from "../../src/workspace/runner-stream.mjs";
import { appendTaskEvents, createTaskRecord, getTaskRecord, summarizeTask, updateTaskRecord } from "../../src/workflow/task-store.mjs";
import { TASK_STATES, canTransition } from "../../src/contracts/v1/task-state.mjs";
import { APPROVAL_TTL_MS, expireTaskIfNeeded, isApprovalExpired } from "../../src/orchestrator/approval-expiry.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { auditFor } from "../../src/audit/index.mjs";
import { executeWorkspaceTool } from "../../src/workspace/executor.mjs";
import { createExecutionEnvelope } from "../../src/contracts/v1/execution-context.mjs";
import { listTasks } from "../../src/orchestrator/tasks.mjs";
import { completeWithStepHeartbeat, withStepHeartbeat } from "../../src/orchestrator/step-heartbeat.mjs";
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";
import { serverSteps, normalizePureChineseTitle, sanitizePlan } from "../../src/orchestrator/plan.mjs";
import { extractTargetFilename, resolveUniqueLongDocPath } from "../../src/orchestrator/longdoc-gate.mjs";
import { createTaskPanel, createTaskState, formatTaskStepMeta, reduceTaskEvent } from "../../frontend/js/task-panel.mjs";
import { STATUS_LABELS, renderProgress, localizeStatusLabel } from "../../frontend/js/progress.mjs";
import { handleChat } from "../../src/orchestrator/entry.mjs";
import { githubAppAccess } from "../../src/orchestrator/github-app.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

function makeFakeElement(tag = "div") {
  const node = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    hidden: false,
    dataset: {},
    style: {},
    children: [],
    attrs: {},
    _listeners: {},
    addEventListener(type, fn) { this._listeners[type] = fn; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = [...items]; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    querySelector(sel) {
      if (this._map?.has(sel)) return this._map.get(sel);
      return null;
    },
    querySelectorAll() { return []; },
  };
  return node;
}

function makeProgressPanel() {
  const map = new Map();
  for (const sel of ["#progress-step", "#progress-badge", "#progress-count", "#progress-details", "#progress-task-id", "#progress-pr", "#progress-fill", ".progress-track", "#progress-idle-hint", "#progress-error", "#progress-list"]) {
    map.set(sel, makeFakeElement("div"));
  }
  const panel = makeFakeElement("section");
  panel._map = map;
  return { panel, map };
}

test("1. PR state stays strictly consistent with GitHub: OPEN + red CI never shows merged", () => {
  const staleTask = {
    taskId: "t-open-red",
    status: "AWAITING_APPROVAL",
    branchState: "merged_main",
    mergeSha: "a".repeat(40),
    headSha: "b".repeat(40),
    pr: { number: 90, url: "https://github.com/o/r/pull/90", merged: true, state: "open" },
    ci: { status: "completed", conclusion: "failure", headSha: "b".repeat(40) },
  };
  const liveOpenPr = { number: 90, html_url: "https://github.com/o/r/pull/90", state: "open", merged: false, merge_commit_sha: null };
  const auth = deriveAuthoritativePrState(staleTask, liveOpenPr);
  assert.equal(auth.state, "open");
  assert.equal(auth.merged, false);
  assert.equal(auth.mergeSha, null);
  assert.equal(auth.badgeLabel, "等待审批");
  assert.doesNotMatch(auth.statusLabel, /已合并/);

  const cleaned = sanitizeTaskPrTruth(staleTask, liveOpenPr);
  assert.equal(cleaned.mergeSha, null);
  assert.notEqual(cleaned.branchState, "merged_main");
  assert.equal(cleaned.pr.merged, false);

  const summary = summarizeTask(staleTask);
  assert.equal(summary.prMerged, false);
  assert.equal(summary.mergeSha, null);
  assert.equal(summary.prState, "open");

  const origDoc = globalThis.document;
  globalThis.document = { createElement: (t) => makeFakeElement(t) };
  try {
    const { panel, map } = makeProgressPanel();
    renderProgress(panel, staleTask, true);
    assert.notEqual(map.get("#progress-badge").textContent, "已合并");
    assert.match(map.get("#progress-step").textContent, /CI 未通过|等待审批/);
    assert.equal(map.get("#progress-pr").dataset.status, "awaiting");
  } finally {
    globalThis.document = origDoc;
  }
});

test("2. buildPullRequestBody emits APPROVED_FILES markers and passes checkPrFileList gate", () => {
  const changedFiles = ["src/a.mjs", "tests/l1/a.test.mjs"];
  const body = buildPullRequestBody({
    task: { taskId: "task-123", summary: "Fix PR body", headSha: "c".repeat(40), diff: [{ path: "src/a.mjs" }, { path: "tests/l1/a.test.mjs" }] },
    ciLine: "https://github.com/o/r/actions/runs/1",
    artifacts: "",
    changedPaths: changedFiles,
  });
  const parsed = parseApprovedFiles(body);
  assert.equal(parsed.found, true);
  assert.deepEqual(parsed.files, changedFiles);
  assert.deepEqual(checkPrFileList({ changedFiles, prBody: body }), []);
  assert.throws(() => buildPullRequestBody({ task: { taskId: "t", diff: [] }, changedPaths: [] }), /pr_approved_files_empty/);
});

test("3. terminal event chain is fail-visible across claim failure, missing token, and persist failure", async () => {
  const failTasks = {
    idFromName: (k) => k,
    get: (key) => ({ fetch: async () => String(key).startsWith("__runner_branch_owner__") ? Response.json({ ok: true }) : new Response(JSON.stringify({ error: "boom" }), { status: 500 }) }),
  };
  const claimRes = await registerRunnerClaim({ TASKS: failTasks }, { userId: "u1", repo: "o/r", taskId: "t1", branch: "code/t1" }, "tc1");
  assert.equal(claimRes.ok, false);
  assert.match(claimRes.reason, /claim_pointer_http_500/);
  assert.match(claimRes.message, /认领/);

  const persistRes = await appendTaskEvents({ TASKS: failTasks }, { userId: "u1", repo: "o/r", taskId: "t1" }, [{ type: "output", data: { lines: ["hi"] } }]);
  assert.equal(persistRes.ok, false);
  assert.match(persistRes.error, /task_event_append_http_500/);
  assert.match(persistRes.message, /写入失败/);

  const yml = readFileSync(new URL("../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  assert.doesNotMatch(yml, /continue-on-error:\s*true/);
  assert.match(yml, /STREAM_CLAIM_REASON=missing_access_credentials/);
  const sStart = yml.indexOf("\n", yml.indexOf("<<'STREAMER'")) + 1;
  const sEnd = yml.indexOf("\n          STREAMER\n");
  const streamer = yml.slice(sStart, sEnd).split("\n").map((line) => line.slice(10)).join("\n");
  const dir = mkdtempSync(join(tmpdir(), "missing-tok-"));
  writeFileSync(join(dir, "streamer.mjs"), streamer);
  let stderr = "";
  try {
    const child = spawn(process.execPath, [join(dir, "streamer.mjs")], {
      env: { PATH: process.env.PATH, STREAM_DIR: dir, WORKER_URL: "http://127.0.0.1:9", INPUT_REPO: "o/r", TASK_ID: "t1", TOOL_CALL_ID: "tc1", CLAIM_ID: "c".repeat(32), TENANT_KEY: "a".repeat(64) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stderr.on("data", (c) => { stderr += c.toString(); });
    child.stdin.end();
    await new Promise((r) => child.on("close", r));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(stderr, /STREAM_WARNING=推送令牌缺失/);

  const state = createTaskState({ taskId: "t1", repo: "o/r", status: "EXECUTING" });
  reduceTaskEvent(state, { seq: 1, type: "stream.warning", data: { code: "claim_failed", message: "Runner 认领失败，已回退最终日志尾部。" } });
  assert.ok(state.lines.some((l) => l.includes("Runner 认领失败")));
  assert.ok(state.steps.some((s) => s.kind === "warning" && s.title.includes("Runner 认领失败")));
});

test("4. all task states and dynamic step labels render in Chinese without exposing English step.id", () => {
  for (const st of TASK_STATES) {
    if (st === "CHAT") continue;
    assert.ok(STATUS_LABELS[st], "missing Chinese label for " + st);
    assert.match(localizeStatusLabel(st), /[\u3400-\u9fff]/u);
    assert.doesNotMatch(localizeStatusLabel(st), /^[A-Z_]+$/);
  }
  const state = createTaskState({ taskId: "t-zh", repo: "o/r", status: "EXECUTING" });
  reduceTaskEvent(state, { seq: 1, type: "status", data: { from: "EXECUTING", to: "AWAITING_APPROVAL" } });
  reduceTaskEvent(state, { seq: 2, type: "step", data: { id: "add-unit-test", title: "", status: "pending" } });
  reduceTaskEvent(state, { seq: 3, type: "ci", data: { status: "pending" } });
  reduceTaskEvent(state, { seq: 4, type: "deploy", data: { status: "completed" } });
  for (const s of state.steps) {
    assert.doesNotMatch(s.title, /EXECUTING|AWAITING_APPROVAL|DELIVERED|add-unit-test|\bpending\b|\bcompleted\b/);
  }
  const origDoc = globalThis.document;
  globalThis.document = { createElement: (t) => makeFakeElement(t) };
  try {
    const { panel, map } = makeProgressPanel();
    renderProgress(panel, { taskId: "t-zh", status: "EXECUTING", steps: [{ id: "english-step-id", title: "", status: "pending" }] }, true);
    const li = map.get("#progress-list").children[0];
    const titleNode = li.children[1].children[0].children[0];
    assert.equal(titleNode.textContent, "执行步骤");
    assert.doesNotMatch(titleNode.textContent, /english-step-id/);
  } finally {
    globalThis.document = origDoc;
  }
});

test("5. AWAITING_APPROVAL expires after 6h, clears index, and preserves Diff/PR/audit evidence", async () => {
  assert.equal(APPROVAL_TTL_MS, 6 * 60 * 60 * 1000);
  assert.equal(canTransition("AWAITING_APPROVAL", "EXPIRED"), true);
  assert.equal(canTransition("EXPIRED", "DELIVERED"), false);

  const created = Date.parse("2026-12-20T00:00:00.000Z");
  const expiresIso = new Date(created + APPROVAL_TTL_MS).toISOString();
  const baseTask = {
    taskId: "t-exp", userId: "u1", repo: "o/r", status: "AWAITING_APPROVAL", version: 1,
    createdAt: new Date(created).toISOString(), statusChangedAt: new Date(created).toISOString(),
    approvalExpiresAt: expiresIso, branch: "code/t-exp", headSha: "d".repeat(40),
    pr: { number: 55, url: "https://github.com/o/r/pull/55", state: "open", merged: false },
    diff: [{ path: "docs/a.md", status: "modified" }],
    steps: [{ id: "server-approval", title: "等待审批", status: "in_progress", source: "server" }],
  };
  assert.equal(isApprovalExpired(baseTask, created + APPROVAL_TTL_MS - 1), false);
  assert.equal(isApprovalExpired(baseTask, created + APPROVAL_TTL_MS), true);

  const store = new Map([["task", baseTask]]);
  const auditEvents = [];
  const removed = [];
  const env = {
    AUDIT: { idFromName: (k) => k, get: () => ({ fetch: async (_u, init) => { auditEvents.push(JSON.parse(init.body)); return Response.json({ ok: true }); } }) },
    TASKS: {
      idFromName: (k) => k,
      get: (id) => ({
        fetch: async (url, init) => {
          if (url.endsWith("/index/remove")) { removed.push(JSON.parse(init.body).taskId); return Response.json({ ok: true }); }
          if (url.endsWith("/read")) return Response.json(store.get("task"));
          if (url.endsWith("/update")) {
            const u = JSON.parse(init.body);
            const next = { ...store.get("task"), ...u.patch, status: u.status, version: store.get("task").version + 1 };
            store.set("task", next);
            return Response.json(next);
          }
          return Response.json({ ok: true });
        },
      }),
    },
  };
  const res = await expireTaskIfNeeded(env, baseTask, { nowMs: created + APPROVAL_TTL_MS + 1000 });
  assert.equal(res.expired, true);
  assert.equal(res.task.status, "EXPIRED");
  assert.deepEqual(res.task.diff, baseTask.diff);
  assert.deepEqual(res.task.pr, baseTask.pr);
  assert.equal(removed.includes("t-exp"), true);
  assert.ok(auditEvents.some((e) => e.eventType === "task.approval.expired" || e.type === "task.approval.expired"));

  // Direct TaskRecord.alarm() path
  const doMap = new Map([["task", { ...baseTask, approvalExpiresAt: new Date(Date.now() - 1000).toISOString() }]]);
  const doState = {
    storage: {
      get: async (k) => doMap.get(k),
      put: async (k, v) => doMap.set(k, v),
      delete: async (k) => doMap.delete(k),
      setAlarm: async () => {},
    },
  };
  const rec = new TaskRecord(doState, env);
  await rec.alarm();
  assert.equal(doMap.get("task").status, "EXPIRED");
  assert.deepEqual(doMap.get("task").diff, baseTask.diff);
});

test("6. entry uses completeWithStepHeartbeat, timeout tracks last progress, and switch copy is truthful", async () => {
  const entry = readFileSync(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8");
  assert.match(entry, /completeWithStepHeartbeat\(/);
  assert.doesNotMatch(entry, /errorCode:/);

  // Idle timeout resets on reportProgress(), so step lasting longer than timeoutMs succeeds while progressing
  const out = await withStepHeartbeat({
    task: { status: "EXECUTING" }, step: "规划", intervalMs: 50, timeoutMs: 40,
    read: async () => ({ status: "EXECUTING" }),
    save: async () => ({}),
  }, async (_signal, { reportProgress }) => {
    await new Promise((r) => setTimeout(r, 20));
    reportProgress();
    await new Promise((r) => setTimeout(r, 20));
    reportProgress();
    await new Promise((r) => setTimeout(r, 20));
    return "progress-kept-alive";
  });
  assert.equal(out, "progress-kept-alive");

  // allowSwitch: false MUST NOT claim model was switched
  const noSwitchProvider = { async complete() { throw new Error("provider_timeout"); } };
  await assert.rejects(completeWithStepHeartbeat({
    task: { status: "EXECUTING" }, step: "规划", provider: noSwitchProvider, messages: [],
    timeoutMs: 50, intervalMs: 25,
    read: async () => ({ status: "EXECUTING" }), save: async () => ({}),
  }, { allowSwitch: false }), /尚未切换其他模型/);

  assert.match(humanizeToolError("step_timeout").humanMessage, /尚未切换其他模型/);
  assert.match(humanizeToolError("模型连续 60 秒无进展，已尝试切换可用模型").humanMessage, /已尝试切换可用模型/);
});

test("7. task panel filters out 0ms step duration matching main progress panel", () => {
  assert.equal(formatTaskStepMeta({ durationMs: 0 }), "");
  assert.equal(formatTaskStepMeta({ durationMs: null }), "");
  assert.equal(formatTaskStepMeta({ durationMs: -5 }), "");
  assert.equal(formatTaskStepMeta({ durationMs: 1200 }), "1.2s");
  assert.match(formatTaskStepMeta({ durationMs: 0, exitCode: 1 }), /1/);
  assert.doesNotMatch(formatTaskStepMeta({ durationMs: 0, exitCode: 1 }), /0ms/);
});

function makeMemoryDoStorage({ failEventKeys = false } = {}) {
  const values = new Map();
  const guard = (k) => { if (failEventKeys && (k === "evMeta" || String(k).startsWith("ev:"))) throw new Error("event_storage_down"); };
  return {
    values,
    async get(k) { guard(k); return values.has(k) ? structuredClone(values.get(k)) : undefined; },
    async put(k, v) { guard(k); values.set(k, structuredClone(v)); },
    async delete(k) { guard(k); return values.delete(k); },
    async setAlarm() {}, async deleteAlarm() {},
  };
}
function makeDoEnv({ repos = ["o/r"], failEventKeys = false } = {}) {
  const bindings = githubAppTestBindings(repos);
  const tasks = new Map();
  const audits = new Map();
  const env = { ...bindings, AUTH_ALLOWED_REPOS: repos.join(","), PROVIDER: "groq", AI_MODEL: "openai/gpt-oss-120b", AI_API_KEY: "test-key" };
  env.TASKS = {
    idFromName: (k) => k,
    get(k) {
      if (!tasks.has(k)) tasks.set(k, new TaskRecord({ storage: makeMemoryDoStorage({ failEventKeys }) }, env));
      const rec = tasks.get(k);
      return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
    },
  };
  env.AUDIT = {
    idFromName: (k) => k,
    get(k) {
      if (!audits.has(k)) audits.set(k, new AuditRecord({ storage: makeMemoryDoStorage() }));
      const rec = audits.get(k);
      return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
    },
  };
  return { env, tasks, audits };
}
test("8. intent routing persists layer/intent/confidence/latencyMs in real TaskRecord/AuditRecord DOs and layer 1 < 300ms", async () => {
  const { env } = makeDoEnv();
  const user = { userId: "u1", actorId: "u1", actorType: "user", authnMethod: "access_jwt", capabilitySet: ["chat:send", "task:read", "task:create", "audit:append"] };
  const start = performance.now();
  const req = new Request("https://example.test/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "wrangler rollback --name openmanus-v2", repo: "o/r" }),
  });
  const resp = await handleChat(req, env, user, {
    listSpecs: async () => [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: {} } }],
    provider: {
      provider: "stub", model: "stub-1", lastUsed: { provider: "stub", model: "stub-1" },
      async completeDetailed() {
        return { text: "", tool_calls: [{ id: "tc-rb", name: "workspace_exec", arguments: { command: "wrangler rollback --name openmanus-v2" } }] };
      },
    },
  });
  const elapsed = performance.now() - start;
  assert.equal(resp.status, 200);
  assert.ok(elapsed < 300, "layer 1 entry took " + elapsed + "ms");
  const body = await resp.json();
  assert.ok(body.threadId);
  assert.equal(body.approvalCard?.status, "pending");
  const persistedTask = await getTaskRecord(env, "u1", "o/r", body.threadId);
  assert.equal(persistedTask.taskId, body.threadId);
  assert.equal(persistedTask.status, "CHAT");
  const persistedEvents = await auditFor(env, { userId: "u1", repo: "o/r", taskId: body.threadId }).read();
  const routedEv = persistedEvents.find((e) => e.type === "intent.routed");
  assert.ok(routedEv, "intent.routed must be re-read from AuditRecord DO storage");
  assert.equal(routedEv.payload.layer, 1);
  assert.equal(routedEv.payload.intent, "single_agent_loop");
  assert.equal(typeof routedEv.payload.confidence, "number");
  assert.ok(Number.isFinite(routedEv.payload.latencyMs) && routedEv.payload.latencyMs >= 0);
});
test("9. longdoc shows planning state before chapters return, and handles empty titles and filename conflicts", () => {
  const origDoc = globalThis.document;
  globalThis.document = { createElement: (t) => makeFakeElement(t) };
  try {
    const { panel, map } = makeProgressPanel();
    renderProgress(panel, {
      taskId: "ld-1", status: "EXECUTING", longDoc: { enabled: true }, steps: serverSteps([]),
    }, true);
    assert.equal(map.get("#progress-step").textContent, "正在规划章节");
    assert.equal(map.get("#progress-count").textContent, "正在规划章节");
    assert.equal(map.get("#progress-list").children.length, 1);
    assert.equal(map.get("#progress-list").children[0].children[1].children[0].children[0].textContent, "正在规划章节");
  } finally {
    globalThis.document = origDoc;
  }
  assert.equal(extractTargetFilename("请写一篇论文", "abcdef123456"), "docs/新论文-abcdef.md");
  assert.equal(resolveUniqueLongDocPath("docs/智能体调度.md", ["docs/智能体调度.md"], "abcdef123456"), "docs/智能体调度-abcdef.md");
  assert.equal(resolveUniqueLongDocPath("docs/智能体调度.md", ["docs/智能体调度.md", "docs/智能体调度-abcdef.md"], "abcdef123456"), "docs/智能体调度-2.md");
});

test("10. step titles are forced to pure Chinese and machineCode stays audit-only", () => {
  const built = serverSteps([{ id: "update-pr", title: "更新 Pull Request 和 CI", status: "pending", source: "model" }]);
  assert.ok(built.some((s) => s.id === "server-pr" && s.title === "创建合并请求"));
  assert.ok(built.every((s) => !/Pull Request/i.test(s.title)));
  const cleaned = sanitizePlan({ steps: [{ id: "update-ui-api", title: "更新 UI 和 API tests" }] });
  assert.doesNotMatch(cleaned[0].title, /[A-Za-z]/);
  assert.doesNotMatch(normalizePureChineseTitle("创建 Pull Request 流程"), /[A-Za-z]/);

  const entry = readFileSync(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8");
  const runner = readFileSync(new URL("../../src/orchestrator/runner.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(entry, /updateTaskRecord\([^;]*machineCode/);
  assert.doesNotMatch(runner, /save\([^;]*machineCode/);
});

test("11. github_installation_validation_failed emits structured console log without tokens or private keys", async () => {
  const bindings = githubAppTestBindings(["o/r"]);
  const leakedToken = "ghs_" + "LEAK_TOKEN_123456";
  const leakedKey = "-----BEGIN " + "PRIVATE KEY-----";
  const env = {
    ...bindings,
    GITHUB_APP_FETCH: async (input, init = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/installation/repositories") {
        return Response.json({ message: "Resource not accessible " + leakedToken + " " + leakedKey }, { status: 403 });
      }
      return bindings.GITHUB_APP_FETCH(input, init);
    },
  };
  const user = { userId: "u-log", actorId: "u-log", actorType: "user" };
  const originalConsoleError = console.error;
  const capturedLogs = [];
  console.error = (...args) => capturedLogs.push(args.map((a) => String(a)).join(" "));
  try {
    const denied = await githubAppAccess(env, user, "o/r");
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "github_installation_validation_failed");
    assert.equal(denied.status, 403);

    const parsed = capturedLogs
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .find((obj) => obj && obj.event === "github_installation_validation_failed");
    assert.ok(parsed, "expected structured console.error log for github_installation_validation_failed");
    assert.equal(parsed.errorCategory, "permission_denied");
    assert.equal(parsed.httpStatus, 403);
    assert.equal(parsed.hasInstallationId, true);
    assert.equal(parsed.repository, "o/r");

    const serialized = JSON.stringify(parsed);
    assert.doesNotMatch(serialized, /ghs_LEAK_TOKEN_123456|PRIVATE KEY|193439823/i);
  } finally {
    console.error = originalConsoleError;
  }
});

test("12. event persistence failure writes streamWarning out-of-band to task snapshot and task panel renders it", async () => {
  const { env } = makeDoEnv({ failEventKeys: true });
  env.MCP_DISPATCH_TOKEN = "test-dispatch-token";
  env.MY_GITHUB_MCP = { async fetch(req) { const rpc = await req.json(); const data = rpc.params.name === "get_branch" ? { name: "code/t-oob", commit: { sha: "a".repeat(40) } } : {}; return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(data) }] } }); } };
  const user = { tenantId: "u1", userId: "u1", actorId: "u1", actorType: "user", authnMethod: "cloudflare-access", capabilitySet: ["workspace:exec", "task:read"] };
  const execCtx = createExecutionEnvelope({ user: "u1", repo: "o/r", ref: "main", taskId: "t-oob-warn", operation: "workspace.init" });
  const task = {
    taskId: "t-oob-warn", userId: "u1", repo: "o/r", status: "EXECUTING", version: 1,
    branch: "code/t-oob", instruction: "run checks", correlationId: execCtx.correlation_id,
    executionContext: execCtx, steps: [], diff: [], createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z",
  };
  await createTaskRecord(env, task);
  const res = await executeWorkspaceTool({
    env, principal: user, task, toolName: "workspace_exec", agentProvider: "gpt", toolCallId: "tc-oob",
    args: { commands: ["echo ok"] },
    runnerDispatch: async () => ({ status: "completed", afterSha: "a".repeat(40), changedPaths: [], logs: ["tail-line"], runId: 12 }),
  });
  assert.equal(res.ok, true);
  assert.match(res.stream_warning, /事件日志写入失败|事件日志持久化异常/);
  const snapshot = await getTaskRecord(env, "u1", "o/r", "t-oob-warn");
  assert.match(snapshot.streamWarning || "", /事件日志写入失败|事件日志持久化异常/);
  const listRes = await listTasks(new URL("https://example.test/api/tasks?repo=o%2Fr"), env, user);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.match(listJson.tasks[0]?.streamWarning || "", /事件日志写入失败|事件日志持久化异常/);
  const origDoc = globalThis.document, origRaf = globalThis.requestAnimationFrame, origInterval = globalThis.setInterval;
  const body = makeFakeElement("body");
  globalThis.document = { body, visibilityState: "visible", createElement: (t) => makeFakeElement(t), addEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => fn();
  globalThis.setInterval = () => 0;
  try {
    let payload = listJson;
    const panel = createTaskPanel({
      api: { tasks: async () => payload, taskEventsUrl: (id, r) => "/api/tasks/" + id + "/events?repo=" + r },
      getRepo: () => "o/r",
      EventSourceImpl: class { addEventListener() {} close() {} },
    });
    await panel.discover();
    const st = panel.state("t-oob-warn");
    assert.match(st.streamWarning || "", /事件日志写入失败|事件日志持久化异常/);
    assert.ok(st.lines.some((l) => l.includes("⚠") && /事件日志/.test(l)));
    assert.ok(st.steps.some((s) => s.kind === "warning" && /事件日志/.test(s.title)));
    const toggle = body.children[0];
    toggle._listeners.click();
    const warnNode = body.children[1].children[2].children[0];
    assert.equal(warnNode.className, "bg-stream-warning");
    assert.match(warnNode.textContent, /^实时日志提醒：.*事件日志/);
    // The fixture task is a December zombie: listTasks now reconciles it to
    // TIMED_OUT (terminal) instead of leaving it EXECUTING forever, so the
    // manual FAILED transition no longer applies — assert the terminal state.
    const terminalStatus = (await getTaskRecord(env, "u1", "o/r", "t-oob-warn")).status;
    assert.equal(terminalStatus, "TIMED_OUT");
    payload = await (await listTasks(new URL("https://example.test/api/tasks?repo=o%2Fr"), env, user)).json();
    await panel.discover();
    assert.equal(panel.state("t-oob-warn").status, "TIMED_OUT");
  } finally {
    globalThis.document = origDoc; globalThis.requestAnimationFrame = origRaf; globalThis.setInterval = origInterval;
  }
});