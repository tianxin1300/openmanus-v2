import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskStreams } from "../../frontend/js/task-stream.mjs";
import { createTaskState, reduceTaskEvent, runtimeLabel } from "../../frontend/js/task-panel.mjs";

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

test("panel reducer groups command output into collapsible steps and tracks status/CI/deploy", () => {
  const state = createTaskState({ taskId: "t1", repo: "o/r", instruction: "run tests", status: "EXECUTING", createdAt: "2026-01-01T00:00:00.000Z" });
  const events = [
    { seq: 1, type: "exec.started", data: { toolCallId: "tc", commands: ["npm test"] } },
    { seq: 2, type: "command.started", data: { toolCallId: "tc", index: 0, command: "npm test" } },
    { seq: 3, type: "output", data: { toolCallId: "tc", index: 0, stream: "stdout", lines: ["ok 1", "ok 2"] } },
    { seq: 4, type: "command.finished", data: { toolCallId: "tc", index: 0, exitCode: 0, durationMs: 1200 } },
    { seq: 5, type: "ci", data: { status: "pending" } },
    { seq: 6, type: "deploy", data: { status: "completed" } },
    { seq: 7, type: "status", at: "2026-01-01T00:01:05.000Z", data: { from: "EXECUTING", to: "DELIVERED", durationMs: 65000 } },
  ];
  for (const ev of [...events, events[2]]) reduceTaskEvent(state, ev);
  const cmd = state.steps.find((s) => s.key === "cmd:tc:0");
  assert.deepEqual(cmd.lines, ["ok 1", "ok 2"]);
  assert.equal(cmd.status, "completed");
  assert.equal(cmd.durationMs, 1200);
  assert.deepEqual(state.lines, ["$ npm test", "ok 1", "ok 2"]);
  assert.equal(state.steps.find((s) => s.key === "ci").status, "in_progress");
  assert.equal(state.steps.find((s) => s.key === "deploy").status, "completed");
  assert.equal(state.status, "DELIVERED");
  assert.match(runtimeLabel(state), /1m05s/);
});

function extractRunnerScripts() {
  const yml = readFileSync(new URL("../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  const sStart = yml.indexOf("\n", yml.indexOf("<<'STREAMER'")) + 1, sEnd = yml.indexOf("\n          STREAMER\n");
  const streamer = yml.slice(sStart, sEnd).split("\n").map((line) => line.slice(10)).join("\n");
  const nStart = yml.indexOf("node --input-type=module -e '", yml.indexOf("sudo -u nobody")) + "node --input-type=module -e '".length;
  const command = yml.slice(nStart, yml.indexOf("' | STREAM_DIR", nStart));
  return { streamer, command };
}

test("workspace runner emits command output line by line and the streamer forwards batches with the claimed token", async () => {
  const { streamer, command } = extractRunnerScripts();
  const dir = mkdtempSync(join(tmpdir(), "runner-stream-"));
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
    const env = { PATH: process.env.PATH, TIMEOUT_SEC: "30", TASK_ID: "task-1", TOOL_CALL_ID: "tc-1", RUNNER_TEMP: dir,
      COMMANDS_JSON: JSON.stringify([{ command: "echo first", binary: "echo", args: ["first"] }, { command: "ls missing-dir", binary: "ls", args: ["missing-dir-xyz"] }]) };
    const exec = spawn(process.execPath, ["--input-type=module", "-e", command], { env, stdio: ["ignore", "pipe", "inherit"] });
    const pipe = spawn(process.execPath, [join(dir, "streamer.mjs")], {
      env: { PATH: process.env.PATH, STREAM_DIR: dir, WORKER_URL: "http://127.0.0.1:" + server.address().port, INPUT_REPO: "o/r", TASK_ID: "task-1", TOOL_CALL_ID: "tc-1", CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "secret" },
      stdio: ["pipe", "ignore", "inherit"] });
    exec.stdout.pipe(pipe.stdin);
    const [execCode] = await Promise.all([new Promise((r) => exec.on("close", r)), new Promise((r) => pipe.on("close", r))]);
    assert.equal(execCode, 1);
    const events = batches.flatMap((b) => b.body.events);
    assert.ok(batches.every((b) => b.url === "/api/runner/events" && b.headers.authorization === "Bearer " + "t".repeat(43) && b.headers["cf-access-client-id"] === "id"));
    assert.deepEqual(batches.map((b) => b.body.seq), batches.map((_, i) => i + 1));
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
