import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskStreams } from "../../frontend/js/task-stream.mjs";
import { createTaskState, reduceTaskEvent, acceptTaskEvent, runtimeLabel, applyTaskSummary, stripAnsi, formatWorkDuration, formatWorkSummaryText, createWorkSummary, renderWorkSummary } from "../../frontend/js/task-panel.mjs";
import { rotationFor } from "../../src/shared/turn-budget.mjs";
import { runTaskApprove, runTaskDeploy } from "../../frontend/js/task-actions.mjs";
class FakeEventSource {
  static all = [];
  constructor(url) { this.url = url; this.listeners = {}; this.closed = false; FakeEventSource.all.push(this); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  emit(type, data) { this.listeners[type]?.({ data: JSON.stringify(data) }); }
  close() { this.closed = true; }
}
test("task streams deduplicate replayed events, close on end and cap open connections", () => {
  FakeEventSource.all = [];
  const seen = [], ended = [];
  const streams = createTaskStreams({ urlFor: (id, repo) => "/api/tasks/" + id + "/events?repo=" + repo, onEvent: (id, ev) => seen.push(id + ":" + ev.seq), onEnd: (id) => ended.push(id), max: 2, EventSourceImpl: FakeEventSource });
  assert.equal(streams.open("a", "o/r"), true);
  assert.equal(FakeEventSource.all[0].url, "/api/tasks/a/events?repo=o/r");
  const source = FakeEventSource.all[0];
  source.emit("task", { seq: 1 }); source.emit("task", { seq: 2 }); source.emit("task", { seq: 1 });
  assert.deepEqual(seen, ["a:1", "a:2"]);
  streams.open("b", "o/r"); streams.open("c", "o/r");
  assert.equal(source.closed, true);
  assert.equal(streams.size(), 2);
  FakeEventSource.all[2].emit("end", {});
  assert.deepEqual(ended, ["c"]);
  assert.equal(streams.has("c"), false);
});
test("assistant stream replaces its placeholder with incremental text and can be cleared", async () => {
  const { createAssistantStream } = await import("../../frontend/js/task-panel.mjs");
  const body = { textContent: "" }, element = { dataset: {}, querySelector: () => body, removed: false, remove() { this.removed = true; } };
  const container = { scrollHeight: 1, append(node) { this.node = node; } };
  const stream = createAssistantStream({ container, createElement: () => element });
  stream.begin(); stream.append("main"); stream.append(" branch");
  assert.equal(body.textContent, "main branch");
  stream.finish(); assert.equal(element.removed, true);
});
test("chat lane emits no summary row, no action cards, and no floating panel", () => {
  const state = createTaskState({ taskId: "chat-1", repo: "o/r", status: "RUNNING", phase: "thinking" });
  assert.equal(state.steps.length, 0);
  reduceTaskEvent(state, { seq: 1, type: "assistant.delta", data: { text: "你好" } });
  reduceTaskEvent(state, { seq: 2, type: "assistant.delta", data: { text: "，世界" } });
  assert.equal(state.streamingText, "你好，世界");
  assert.equal(state.steps.length, 0);
  const srcPanel = readFileSync(new URL("../../frontend/js/task-panel.mjs", import.meta.url), "utf8");
  const srcCss = readFileSync(new URL("../../frontend/styles/task-panel.css", import.meta.url), "utf8");
  const srcLoop = readFileSync(new URL("../../src/orchestrator/tool-loop.mjs", import.meta.url), "utf8");
  for (const forbidden of ["bg-task-panel", "bg-task-toggle", "createTaskPanel(", "action-card", "renderActionCard", "classifyCardKind"]) {
    assert.equal(srcPanel.includes(forbidden), false, "task-panel.mjs must not contain " + forbidden);
    assert.equal(srcCss.includes(forbidden), false, "task-panel.css must not contain " + forbidden);
  }
  assert.equal(srcLoop.includes("命令已完成，输出："), false, "tool-loop must not short-circuit with template output");
});
test("single-line work summary formats live/done duration + file diff, aligns by toolCallId, dedupes output, and keeps warnings folded", () => {
  assert.equal(stripAnsi("\u001b[32mmain\u001b[0m"), "main");
  assert.equal(formatWorkDuration(12), "12秒");
  assert.equal(formatWorkDuration(231), "3分51秒");
  const startIso = "2026-01-01T00:00:00.000Z";
  const state = createTaskState({ taskId: "t1", repo: "o/r", instruction: "edit and test", status: "EXECUTING", createdAt: startIso });
  const events = [
    { seq: 1, type: "tool.call.started", at: startIso, data: { toolCallId: "f1", tool: "update_file", args: JSON.stringify({ path: "src/a.mjs" }) } },
    { seq: 2, type: "tool.call.finished", at: "2026-01-01T00:00:05.000Z", data: { toolCallId: "f1", tool: "update_file", ok: true, result: JSON.stringify({ additions: 21, deletions: 7 }) } },
    { seq: 3, type: "exec.started", at: "2026-01-01T00:00:06.000Z", data: { toolCallId: "tc-a", commands: ["git branch --show-current"] } },
    { seq: 4, type: "command.started", at: "2026-01-01T00:00:06.000Z", data: { toolCallId: "tc-a", index: 0, command: "git branch --show-current" } },
    // Out-of-order output for tc-b MUST NOT land in tc-a
    { seq: 5, type: "output", at: "2026-01-01T00:00:07.000Z", data: { toolCallId: "tc-b", index: 0, stream: "stdout", lines: ["from-b"] } },
    { seq: 6, type: "output", at: "2026-01-01T00:00:08.000Z", data: { toolCallId: "tc-a", index: 0, stream: "stdout", lines: ["\u001b[32mmain\u001b[0m"] } },
    // Duplicate batch for tc-a MUST be deduped
    { seq: 7, type: "output", at: "2026-01-01T00:00:08.500Z", data: { toolCallId: "tc-a", index: 0, stream: "stdout", lines: ["\u001b[32mmain\u001b[0m"] } },
    { seq: 8, type: "command.finished", at: "2026-01-01T00:00:10.000Z", data: { toolCallId: "tc-a", index: 0, exitCode: 0, durationMs: 4000 } },
    { seq: 9, type: "command.started", at: "2026-01-01T00:00:10.000Z", data: { toolCallId: "tc-b", index: 0, command: "echo b" } },
    { seq: 10, type: "stream.warning", at: "2026-01-01T00:00:11.000Z", data: { message: "\u001b[33mminor noise\u001b[0m" } },
  ];
  for (const ev of events) reduceTaskEvent(state, ev);
  const stepA = state.steps.find((s) => s.key === "tool:tc-a");
  const stepB = state.steps.find((s) => s.key === "tool:tc-b");
  assert.deepEqual(stepA.lines, ["main"]);
  assert.deepEqual(stepB.lines, ["from-b"]);
  assert.equal(state.steps.some((s) => s.status === "failed"), false);
  assert.ok(state.systemLogs.includes("minor noise"));
  const live = formatWorkSummaryText(state, Date.parse("2026-01-01T00:00:12.000Z"));
  assert.equal(live.running, true);
  // Devin running line: 正在工作 Xs first, current action as short suffix.
  assert.equal(live.label, "正在工作 12秒 · Ran echo b");
  assert.equal(live.diffText, " +21 -7");
  reduceTaskEvent(state, { seq: 11, type: "status", at: "2026-01-01T00:03:51.000Z", data: { from: "EXECUTING", to: "DELIVERED" } });
  const done = formatWorkSummaryText(state, Date.parse("2026-01-01T00:05:00.000Z"));
  assert.equal(done.running, false);
  assert.equal(done.label, "工作了3分51秒");
  assert.equal(done.diffText, " +21 -7");
  assert.equal(done.label + done.diffText, "工作了3分51秒 +21 -7");
  assert.equal(state.steps.some((s) => s.status === "in_progress"), false);
});
function extractRunnerScripts() {
  const yml = readFileSync(new URL("../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  const sStart = yml.indexOf("\n", yml.indexOf("<<'STREAMER'")) + 1, sEnd = yml.indexOf("\n          STREAMER\n");
  const streamer = yml.slice(sStart, sEnd).split("\n").map((line) => line.slice(10)).join("\n");
  return { streamer, commandPath: new URL("../../scripts/runner-execute-sandbox.mjs", import.meta.url) };
}
test("workspace runner emits command output line by line and the streamer forwards batches with the claimed token", async () => {
  const { streamer, commandPath } = extractRunnerScripts();
  const dir = mkdtempSync(join(tmpdir(), "runner-stream-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "code/test-task-panel"], { cwd: workspace });
  execFileSync("git", ["config", "user.name", "Runner fixture"], { cwd: workspace });
  execFileSync("git", ["config", "user.email", "runner-fixture@example.invalid"], { cwd: workspace });
  writeFileSync(join(workspace, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: workspace });
  execFileSync("git", ["commit", "-qm", "runner fixture"], { cwd: workspace });
  mkdirSync(join(workspace, "scripts"), { recursive: true });
  writeFileSync(join(workspace, "scripts", "runner-log-policy.mjs"), readFileSync(new URL("../../scripts/runner-log-policy.mjs", import.meta.url)));
  writeFileSync(join(dir, "streamer.mjs"), streamer);
  writeFileSync(join(dir, "token"), "t".repeat(43));
  const batches = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => { batches.push({ headers: req.headers, url: req.url, body: JSON.parse(body) }); res.end("{}"); });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const targetBranch = "code/test-task-panel";
    const env = { PATH: process.env.PATH, TIMEOUT_SEC: "30", TASK_ID: "task-1", TOOL_CALL_ID: "tc-1", TARGET_BRANCH: targetBranch, RUNNER_TEMP: dir,
      COMMANDS_JSON: JSON.stringify([{ command: "echo first", binary: "echo", args: ["first"] }, { command: "ls missing-dir", binary: "ls", args: ["missing-dir-xyz"] }]), READ_ONLY: "false" };
    env.WORKSPACE_DIR = workspace; env.GIT_CONFIG_COUNT = "1"; env.GIT_CONFIG_KEY_0 = "safe.directory"; env.GIT_CONFIG_VALUE_0 = workspace; env.GIT_CONFIG_GLOBAL = "/dev/null"; env.GIT_CONFIG_NOSYSTEM = "1";
    const exec = spawn(process.execPath, [commandPath.pathname], { cwd: workspace, env, stdio: ["ignore", "pipe", "inherit"] });
    const pipe = spawn(process.execPath, [join(dir, "streamer.mjs")], {
      env: { PATH: process.env.PATH, STREAM_DIR: dir, WORKER_URL: "http://127.0.0.1:" + server.address().port, INPUT_REPO: "o/r", TASK_ID: "task-1", TARGET_BRANCH: targetBranch, TOOL_CALL_ID: "tc-1", CLAIM_ID: "c".repeat(32), TENANT_KEY: "a".repeat(64), CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "secret" },
      stdio: ["pipe", "ignore", "inherit"] });
    exec.stdout.pipe(pipe.stdin);
    const [execCode] = await Promise.all([new Promise((r) => exec.on("close", r)), new Promise((r) => pipe.on("close", r))]);
    assert.equal(execCode, 1);
    const events = batches.flatMap((b) => b.body.events);
    assert.ok(batches.every((b) => b.url === "/api/runner/events" && b.headers.authorization === "Bearer " + "t".repeat(43) && b.headers["cf-access-client-id"] === "id"));
    assert.deepEqual(batches.map((b) => b.body.seq), batches.map((_, i) => i + 1));
    assert.equal(batches.at(-1).body.final, true);
    assert.equal(batches.at(-1).body.degraded, false);
    assert.equal(batches[0].body.tool_call_id, "tc-1");
    assert.deepEqual(events.filter((e) => e.type === "command.started").map((e) => e.data.command), ["echo first", "ls missing-dir"]);
    assert.ok(events.some((e) => e.type === "output" && e.data.lines.includes("first")));
    const finished = events.filter((e) => e.type === "command.finished");
    assert.equal(finished[0].data.exitCode, 0);
    assert.notEqual(finished[1].data.exitCode, 0);
    const result = JSON.parse(readFileSync(join(dir, "workspace-exec-result.json"), "utf8"));
    assert.equal(result.results[0].stdout.trim(), "first");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("command card dedupes, silences tool.mounted noise, one row per tool_call_id, and stops timers on finish", () => {
  const state = createTaskState({ taskId: "chat-terminal", repo: "o/r", status: "RUNNING", createdAt: "2026-01-01T00:00:00.000Z" });
  const events = [
    { seq: 1, type: "tool.mounted", data: { count: 78 } },
    { seq: 2, type: "tool.mounted", data: { count: 78 } },
    { seq: 3, type: "tool.call.started", data: { toolCallId: "tc-branch", tool: "workspace_exec" } },
    { seq: 4, type: "exec.started", data: { toolCallId: "tc-branch", commands: ["git branch --show-current"] } },
    { seq: 5, type: "command.started", data: { toolCallId: "tc-branch", index: 0, command: "git branch --show-current" } },
    { seq: 6, type: "command.started", data: { toolCallId: "tc-branch", index: 0, command: "git branch --show-current" } },
    { seq: 7, type: "output", data: { toolCallId: "tc-branch", index: 0, lines: ["\u001b[32mmain\u001b[0m"] } },
    { seq: 8, type: "command.finished", data: { toolCallId: "tc-branch", index: 0, exitCode: 0 } },
    { seq: 9, type: "exec.finished", data: { toolCallId: "tc-branch", status: "completed", durationMs: 18000 } },
    { seq: 10, type: "tool.call.finished", data: { toolCallId: "tc-branch", tool: "workspace_exec", ok: true } },
  ];
  for (const event of events) reduceTaskEvent(state, event);
  // tool.call.*, exec.* and command.* for one id update a single row.
  assert.equal(state.steps.filter((step) => step.toolCallId === "tc-branch").length, 1);
  assert.equal(state.steps[0].key, "tool:tc-branch");
  assert.equal(state.steps[0].title, "git branch --show-current");
  assert.equal(state.steps[0].durationMs, 18000);
  assert.equal(state.toolMountCount, 78);
  assert.equal(state.lines.filter((line) => line === "$ git branch --show-current").length, 1);
  assert.equal(state.lines.filter((line) => line === "main").length, 1);
  reduceTaskEvent(state, { seq: 11, type: "command.started", at: "2026-01-01T00:00:10.000Z", data: { toolCallId: "tc-2", index: 0, command: "echo hi" } });
  assert.equal(state.steps.find((s) => s.key === "tool:tc-2").status, "in_progress");
  applyTaskSummary(state, { status: "CHAT", chatTurnState: "done", updatedAt: "2026-01-01T00:00:18.000Z" });
  assert.equal(state.finishedAt, "2026-01-01T00:00:18.000Z");
  assert.equal(state.steps.some((s) => s.status === "in_progress"), false);
  assert.match(runtimeLabel(state), /用时|Took/);
});
test("AWAITING_APPROVAL displays waiting-for-approval state instead of finished", () => {
  const state = createTaskState({ taskId: "t-await", repo: "o/r", status: "EXECUTING", createdAt: "2026-01-01T00:00:00.000Z" });
  reduceTaskEvent(state, { seq: 1, type: "status", at: "2026-01-01T00:00:45.000Z", data: { from: "EXECUTING", to: "AWAITING_APPROVAL" } });
  assert.equal(state.status, "AWAITING_APPROVAL");
  assert.equal(state.finishedAt, null);
  const label = runtimeLabel(state, Date.parse("2026-01-01T00:01:00.000Z"));
  assert.match(label, /Awaiting approval|等待批准/);
  assert.doesNotMatch(label, /Took|用时/);
  applyTaskSummary(state, { status: "DELIVERED", updatedAt: "2026-01-01T00:02:00.000Z" });
  assert.equal(state.finishedAt, "2026-01-01T00:02:00.000Z");
  assert.match(runtimeLabel(state), /Took|用时/);
});
test("runTaskApprove refreshes terminal state and runTaskDeploy triggers SSE resubscribe and replay", async () => {
  FakeEventSource.all = [];
  const eventsSeen = [];
  const streams = createTaskStreams({
    urlFor: (id, repo) => "/api/tasks/" + id + "/events?repo=" + repo,
    onEvent: (id, ev) => eventsSeen.push(ev.seq),
    EventSourceImpl: FakeEventSource,
  });
  streams.open("t-dep", "o/r");
  FakeEventSource.all[0].emit("task", { seq: 1 });
  FakeEventSource.all[0].emit("end", {});
  assert.equal(streams.has("t-dep"), false);
  const updates = [];
  const api = {
    approve: async () => ({ status: "DELIVERED", prNumber: 88, mergeSha: "abc123", needsDeploy: true }),
    deploy: async () => ({ status: "pending", message: "deploy queued" }),
    task: async (id) => ({ taskId: id, repo: "o/r", status: "DELIVERED", deployStatus: "pending", updatedAt: "2026-01-01T00:03:00.000Z" }),
  };
  await runTaskApprove({
    api, task: { taskId: "t-dep", repo: "o/r", pr: { number: 88 } },
    approveBtn: { disabled: false }, approveCancelBtn: { hidden: false },
    resetApproveArm: () => {}, notifiedStates: new Set(), addMessage: () => {}, paint: () => {},
    onTaskUpdated: (latest, opts) => updates.push({ phase: opts.reason, status: latest.status, resubscribe: opts.resubscribe }),
  });
  await runTaskDeploy({
    api, task: { taskId: "t-dep", repo: "o/r" },
    deployBtn: { disabled: false, textContent: "申请部署" },
    addMessage: () => {}, paint: () => {},
    onTaskUpdated: (latest, opts) => {
      updates.push({ phase: opts.reason, deployStatus: latest.deployStatus, resubscribe: opts.resubscribe });
      if (opts.resubscribe) streams.open(latest.taskId, latest.repo, { restart: true });
    },
  });
  assert.deepEqual(updates, [
    { phase: "approve", status: "DELIVERED", resubscribe: false },
    { phase: "deploy", deployStatus: "pending", resubscribe: true },
  ]);
  assert.equal(FakeEventSource.all.length, 2);
  const panelState = createTaskState({ taskId: "t-dep", repo: "o/r", status: "DELIVERED", createdAt: "2026-01-01T00:00:00.000Z" });
  reduceTaskEvent(panelState, { seq: 1, type: "status", at: "2026-01-01T00:01:00.000Z", data: { from: "AWAITING_APPROVAL", to: "DELIVERED" } });
  const beforeReplay = panelState.steps.length;
  FakeEventSource.all[1].emit("task", { seq: 1, type: "status", at: "2026-01-01T00:01:00.000Z", data: { from: "AWAITING_APPROVAL", to: "DELIVERED" } });
  reduceTaskEvent(panelState, { seq: 1, type: "status", at: "2026-01-01T00:01:00.000Z", data: { from: "AWAITING_APPROVAL", to: "DELIVERED" } });
  assert.equal(panelState.steps.length, beforeReplay);
  const deployEv = { seq: 2, type: "deploy", at: "2026-01-01T00:03:01.000Z", data: { status: "pending" } };
  FakeEventSource.all[1].emit("task", deployEv);
  reduceTaskEvent(panelState, deployEv);
  assert.equal(panelState.deployStatus, "pending");
  assert.equal(panelState.finishedAt, null);
  assert.equal(panelState.steps.find((s) => s.key === "deploy").status, "in_progress");
  assert.deepEqual(eventsSeen, [1, 1, 2]);
});
test("workspace sandbox executor preserves traversal regex fix", () => {
  const executor = readFileSync(new URL("../../scripts/runner-execute-sandbox.mjs", import.meta.url), "utf8");
  assert.ok(executor.includes(String.raw`\.\.(?:\/|$)`));
});
test("workspace-runner build_sandbox_env deduplicates keys (last wins), omits empty values, blocks inherited env and excludes secrets", () => {
  const yml = readFileSync(new URL("../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  const start = yml.indexOf("# SANDBOX_ENV_BUILDER_START");
  const end = yml.indexOf("# SANDBOX_ENV_BUILDER_END");
  assert.ok(start !== -1 && end > start, "builder markers must exist");
  const builderFn = yml.slice(start, end).split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  const script = [
    "set -euo pipefail",
    builderFn,
    "build_sandbox_env \"$@\"",
    "exec /usr/bin/env -i \"${SANDBOX_ENV_ARGS[@]}\" /usr/bin/env -0",
  ].join("\n");
  const args = [
    "FOO=first",
    "FOO=second",
    "PATH=/old/bin",
    "PATH=/new/bin",
    "EMPTY=",
    "LAST_EMPTY=present",
    "LAST_EMPTY=",
    'COMMANDS_JSON=[{"command":"echo a=b"}]',
    "HOME=/tmp/sbx",
    "CI=true",
    "NODE_ENV=test",
    "TIMEOUT_SEC=60",
    "TASK_ID=task-1",
    "TOOL_CALL_ID=tc-1",
    "RUNNER_TEMP=/tmp/res",
    "RUNNER_ACCESS_CLIENT_ID=v1",
    "RUNNER_ACCESS_CLIENT_SECRET=v1",
    "CF_ACCESS_CLIENT_ID=v1",
    "CF_ACCESS_CLIENT_SECRET=v1",
    "GITHUB_TOKEN=v1",
    "CUSTOM_SECRET=v1",
    "MY_API_KEY=v1",
    "lowercase_secret=v1",
    "OTHER_ACCESS_KEY=v1",
    "MY_CREDENTIAL=v1",
    "NOT_A_PAIR",
    "BAD-KEY=nope",
  ];
  const proc = spawnSync("bash", ["-c", script, "test", ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      INHERITED_LEAK: "must-not-appear",
      RUNNER_ACCESS_CLIENT_ID: "v2",
      RUNNER_ACCESS_CLIENT_SECRET: "v2",
      CF_ACCESS_CLIENT_ID: "v2",
      CF_ACCESS_CLIENT_SECRET: "v2",
    },
  });
  assert.equal(proc.status, 0, proc.stderr);
  const rawEntries = proc.stdout.split("\0").filter(Boolean);
  const counts = new Map();
  const map = new Map();
  for (const entry of rawEntries) {
    const eq = entry.indexOf("=");
    assert.ok(eq > 0, "entry must contain key=value: " + entry);
    const k = entry.slice(0, eq), v = entry.slice(eq + 1);
    counts.set(k, (counts.get(k) || 0) + 1);
    map.set(k, v);
  }
  assert.equal(counts.get("FOO"), 1);
  assert.equal(map.get("FOO"), "second");
  assert.equal(counts.get("PATH"), 1);
  assert.equal(map.get("PATH"), "/new/bin");
  assert.equal(map.has("EMPTY"), false);
  assert.equal(map.has("LAST_EMPTY"), false);
  assert.equal(map.has("INHERITED_LEAK"), false);
  for (const forbidden of [
    "RUNNER_ACCESS_CLIENT_ID", "RUNNER_ACCESS_CLIENT_SECRET",
    "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET",
    "GITHUB_TOKEN", "CUSTOM_SECRET", "MY_API_KEY",
    "lowercase_secret", "OTHER_ACCESS_KEY", "MY_CREDENTIAL",
  ]) {
    assert.equal(map.has(forbidden), false, "forbidden key leaked: " + forbidden);
  }
  assert.equal(map.get("COMMANDS_JSON"), '[{"command":"echo a=b"}]');
  assert.equal(map.get("HOME"), "/tmp/sbx");
  assert.equal(map.get("CI"), "true");
  assert.equal(map.get("NODE_ENV"), "test");
  assert.equal(map.get("TIMEOUT_SEC"), "60");
  assert.equal(map.get("TASK_ID"), "task-1");
  assert.equal(map.get("TOOL_CALL_ID"), "tc-1");
  assert.equal(map.get("RUNNER_TEMP"), "/tmp/res");
  assert.equal(rawEntries.length, map.size);
  const emptyScript = [
    "set -euo pipefail",
    builderFn,
    "build_sandbox_env \"EMPTY=\" \"RUNNER_ACCESS_CLIENT_SECRET=x\"",
    "exec /usr/bin/env -i \"${SANDBOX_ENV_ARGS[@]}\" /usr/bin/env -0",
  ].join("\n");
  const emptyProc = spawnSync("bash", ["-c", emptyScript], { encoding: "utf8" });
  assert.equal(emptyProc.status, 0, emptyProc.stderr);
  assert.equal(emptyProc.stdout, "");
});
test("Runner branch preflight failure still emits exit code and stdout/stderr artifacts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-branch-failure-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "code/actual"], { cwd: workspace });
  execFileSync("git", ["config", "user.name", "Runner fixture"], { cwd: workspace });
  execFileSync("git", ["config", "user.email", "runner-fixture@example.invalid"], { cwd: workspace });
  writeFileSync(join(workspace, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: workspace });
  execFileSync("git", ["commit", "-qm", "runner fixture"], { cwd: workspace });
  try {
    const env = {
      PATH: process.env.PATH, WORKSPACE_DIR: workspace, RUNNER_TEMP: dir, TASK_ID: "task-branch-failure",
      TOOL_CALL_ID: "tc-branch-failure", TARGET_BRANCH: "code/expected",
      COMMANDS_JSON: JSON.stringify([{ command: "echo never", binary: "echo", args: ["never"] }]),
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: workspace,
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"
    };
    const proc = spawnSync(process.execPath, [new URL("../../scripts/runner-execute-sandbox.mjs", import.meta.url).pathname], { cwd: workspace, env, encoding: "utf8" });
    assert.equal(proc.status, 1);
    const result = JSON.parse(readFileSync(join(dir, "workspace-exec-result.json"), "utf8"));
    assert.equal(result.exitCode, 128);
    assert.match(result.stderr, /runner_task_branch_mismatch/);
    assert.ok(readFileSync(join(dir, "command-0-stdout.log"), "utf8") !== undefined);
    assert.match(readFileSync(join(dir, "command-0-stderr.log"), "utf8"), /runner_task_branch_mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("chat and panel stream replays deliver each assistant.delta only once", () => {
  const state = createTaskState({ taskId: "chat-dedupe", repo: "o/r", status: "RUNNING", phase: "thinking" });
  const delivered = [];
  const event = { seq: 1, type: "assistant.delta", data: { text: "你好" } };
  if (acceptTaskEvent(state, event)) delivered.push(event.data.text);
  if (acceptTaskEvent(state, event)) delivered.push(event.data.text);
  assert.equal(state.streamingText, "你好");
  assert.deepEqual(delivered, ["你好"]);
});
test("resetTurn freezes previous turn, starts fresh current turn keeping lastSeq for SSE replay dedupe, and summary renders single folded details row", () => {
  const ws = createWorkSummary({ api: { taskEventsUrl: () => "/e" }, EventSourceImpl: FakeEventSource });
  ws.track({ taskId: "t-turn", repo: "o/r", status: "RUNNING", turnId: "turn-1" }, { subscribe: false });
  ws.event("t-turn", { seq: 1, type: "command.started", data: { toolCallId: "tc1", index: 0, command: "git status", turnId: "turn-1" } });
  assert.equal(ws.hasWork("t-turn"), true);
  ws.resetTurn("t-turn", { turnId: "turn-2" });
  assert.equal(ws.hasWork("t-turn"), false, "new turn starts with no steps");
  assert.equal(ws.hasWork("t-turn", "turn-1"), true, "previous turn row is frozen and retained, not cleared");
  ws.event("t-turn", { seq: 1, type: "command.started", data: { toolCallId: "tc1", index: 0, command: "git status", turnId: "turn-1" } });
  assert.equal(ws.hasWork("t-turn"), false, "replayed seq is deduped by lastSeq, not re-applied to the new turn");
  assert.equal(ws.state("t-turn", "turn-1").steps.length, 1, "replay does not duplicate the frozen row");
  ws.event("t-turn", { seq: 2, type: "command.started", data: { toolCallId: "tc2", index: 0, command: "git diff", turnId: "turn-2" } });
  assert.equal(ws.hasWork("t-turn"), true);
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      return {
        tag, className: "", dataset: {}, children: [], open: true, textContent: "",
        addEventListener() {}, append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = [...nodes]; },
        querySelector() { return null; }, remove() {},
      };
    },
  };
  try {
    const node = renderWorkSummary(ws.state("t-turn"));
    assert.equal(node.tag, "details");
    assert.equal(node.className, "work-summary");
    assert.equal(node.open, false);
    assert.equal(node.children[0].tag, "summary");
    assert.equal(node.children[0].children[0].textContent, ">");
  } finally { globalThis.document = prevDoc; }
});
test("rotationFor reports rotation only after a real upstream failure to a different model", () => {
  assert.equal(rotationFor([{ model: "b", outcome: "ok" }], "a"), null);
  assert.equal(rotationFor([{ model: "a", outcome: "error" }, { model: "a", outcome: "ok" }], "a"), null);
  assert.equal(rotationFor([{ model: "a", outcome: "ok" }, { model: "b", outcome: "500" }], "a"), null);
  const rot = rotationFor([{ model: "a", outcome: "error" }, { model: "b", outcome: "ok" }], "a");
  assert.ok(rot && rot.from && rot.to && rot.from !== rot.to && rot.reason === "已切换至可用模型");
});
test("per-action collapsible rows format Thought/Ran/MCP/Read/Searched/Edited, fold notes, and dedupe output", async () => {
  const { formatActionLabel, renderWorkSummary } = await import("../../frontend/js/task-panel.mjs");
  assert.equal(formatActionLabel({ kind: "thought", durationMs: 1200 }), "Thought for 1s");
  assert.equal(formatActionLabel({ kind: "command", title: "git branch --show-current" }), "Ran git branch --show-current");
  assert.equal(formatActionLabel({ kind: "mcp", tool: "get_pr", branch: "main" }), "Called get_pr on MCP · main");
  assert.equal(formatActionLabel({ kind: "read", path: "README.md" }), "Read README.md");
  assert.equal(formatActionLabel({ kind: "search", query: "rotationFor" }), "Searched rotationFor");
  assert.equal(formatActionLabel({ kind: "edit", path: "src/a.mjs", additions: 21, deletions: 7 }), "Edited src/a.mjs +21 -7");
  const state = createTaskState({ taskId: "t-act", repo: "o/r", status: "EXECUTING" });
  reduceTaskEvent(state, { seq: 1, type: "thought", data: { text: "thinking", durationMs: 1000 } });
  reduceTaskEvent(state, { seq: 2, type: "command.started", data: { toolCallId: "tc-a", index: 0, command: "git status" } });
  reduceTaskEvent(state, { seq: 3, type: "output", data: { toolCallId: "tc-a", index: 0, stream: "stdout", lines: ["clean", "clean"] } });
  reduceTaskEvent(state, { seq: 4, type: "tool.call.started", data: { toolCallId: "tc-b", tool: "get_file_contents", args: JSON.stringify({ path: "README.md" }) } });
  reduceTaskEvent(state, { seq: 5, type: "stream.warning", data: { message: "minor warning" } });
  const stepA = state.steps.find((st) => st.toolCallId === "tc-a");
  assert.deepEqual(stepA.lines, ["clean"]);
  const prevDoc = globalThis.document;
  const makeEl = (tag) => ({
    tag, className: "", dataset: {}, children: [], open: false, textContent: "", hidden: false,
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {}, append(...n) { this.children.push(...n); },
    replaceChildren(...n) { this.children = [...n]; }, querySelector() { return null; }, remove() {},
  });
  globalThis.document = { createElement: makeEl, createTextNode: (t) => ({ textContent: t }) };
  try {
    const node = renderWorkSummary(state, { open: false });
    assert.equal(node.open, false);
    const panel = node._summaryPanel;
    const rows = panel.children.filter((c) => c.className === "work-summary-step");
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => r.tag === "details" && r.open === false));
    assert.equal(rows[1].dataset.callId, "tc-a");
    assert.equal(rows[1].children.find((c) => c.tag === "pre").textContent, "clean");
    const notes = panel.children.find((c) => c.className === "work-summary-notes");
    assert.ok(notes && notes.open === false);
  } finally { globalThis.document = prevDoc; }
});
test("markdown renders GFM tables safely and doc attachment card exposes preview/expand/download", async () => {
  const { enhanceMarkdownTables, createDocAttachmentCard } = await import("../../frontend/js/messages.mjs");
  const prevDoc = globalThis.document;
  const makeEl = (tag) => ({
    tag, className: "", children: [], textContent: "", listeners: {},
    classList: { toggle(cls, on) { this[cls] = on; }, add() {}, remove() {} },
    addEventListener(k, fn) { this.listeners[k] = fn; },
    append(...n) { this.children.push(...n); }, replaceChildren(...n) { this.children = [...n]; },
  });
  globalThis.document = { createElement: makeEl, createTextNode: (t) => ({ textContent: t }) };
  try {
    const pEl = makeEl("p"); pEl.textContent = "| Col A | Col B |\n| --- | --- |\n| v1 | v2 |";
    const root = makeEl("div"); root.children.push(pEl);
    enhanceMarkdownTables(root);
    const table = root.children.find((c) => c.tag === "table");
    assert.ok(table && table.className === "md-table");
    assert.equal(table.children[0].children[0].children.length, 2);
    assert.equal(table.children[1].children[0].children.length, 2);
    const full = "Line ".repeat(80);
    const card = createDocAttachmentCard({ path: "docs/report.md", content: full, additions: 10, deletions: 0 });
    assert.equal(card.className, "doc-attach-card");
    const head = card.children[0], preview = card.children[1];
    assert.equal(head.children[0].textContent, "report.md");
    assert.ok(preview.textContent.length < full.length);
    const buttons = head.children.find((c) => c.className === "doc-attach-actions").children;
    assert.equal(buttons[0].textContent, "展开");
    assert.equal(buttons[1].textContent, "下载");
    buttons[0].listeners.click();
    assert.equal(preview.textContent, full);
    assert.equal(buttons[0].textContent, "收起");
  } finally { globalThis.document = prevDoc; }
  const appSrc = readFileSync(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");
  assert.match(appSrc, /event\?\.type === "assistant\.delta".*assistantStream\.applyDelta/);
});

