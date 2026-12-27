import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { TaskRecord } from "../../src/workflow/task-record.mjs";

function makeStorage(seed = {}) {
  const values = new Map(Object.entries(seed));
  let alarm = null;
  return {
    async get(key) { return values.has(key) ? structuredClone(values.get(key)) : undefined; },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { values.delete(key); },
    async setAlarm(when) { alarm = when; },
    async deleteAlarm() { alarm = null; },
    getAlarm() { return alarm; },
    values,
  };
}

function relayValidator(relay, inputs) {
  const marker = "          python3 - <<'PY'\n";
  const start = relay.indexOf(marker);
  assert.ok(start >= 0, "Relay must contain its inline Python validator");
  const bodyStart = start + marker.length;
  const end = relay.indexOf("\n          PY", bodyStart);
  assert.ok(end > bodyStart, "Relay validator heredoc must close");
  const script = relay.slice(bodyStart, end).split("\n").map(line => line.startsWith("          ") ? line.slice(10) : line).join("\n");
  const env = {
    CURRENT_REPOSITORY: "tianxin1300/openmanus-v2",
    TRIGGER_ACTOR: "tianxin1300",
    TARGET_WORKFLOW: "workspace-runner.yml",
    TARGET_REF: "main",
    TARGET_INPUTS: JSON.stringify(inputs),
    REQUEST_ID: "mcp-" + "a".repeat(48),
    CURRENT_RUN_ID: "999999",
    GITHUB_TOKEN: "fixture-token",
  };
  const bootstrap = `
import json, urllib.request
class FakeResponse:
    def __init__(self, status, payload): self.status, self.payload = status, payload
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self): return json.dumps(self.payload).encode()
def fake_urlopen(request, timeout=20):
    url = request.full_url
    method = getattr(request, "method", "GET")
    if method == "POST" and url.endswith("/actions/workflows/workspace-runner.yml/dispatches"):
        return FakeResponse(204, {})
    if url.endswith("/actions/workflows/workspace-runner.yml/runs?event=workflow_dispatch&per_page=100"):
        return FakeResponse(200, {"workflow_runs":[]})
    if url.endswith("/git/ref/heads/main"):
        return FakeResponse(200, {"object":{"sha":"a"*40}})
    if url.endswith("/actions/workflows/workspace-runner.yml"):
        return FakeResponse(200, {"state":"active","path":".github/workflows/workspace-runner.yml"})
    raise AssertionError("unexpected relay API URL: " + url)
urllib.request.urlopen = fake_urlopen
exec(${JSON.stringify(script)})
`;
  try {
    execFileSync("python3", ["-c", bootstrap], { encoding: "utf8", env: { ...process.env, ...env } });
    return { ok: true, stderr: "" };
  } catch (error) {
    return { ok: false, stderr: String(error.stderr || "") };
  }
}

function workspaceInputs(overrides = {}) {
  return {
    repo: "tianxin1300/openmanus-v2",
    branch: "code/task-lock-1",
    task_id: "task-12345678-1234-4123-8123-123456789abc",
    tool_call_id: "tc-contract-1",
    commands_json: JSON.stringify([{ ok: true, command: "git status", binary: "git", args: ["status"] }]),
    timeout_sec: "60",
    snapshot_sha: "a".repeat(40),
    request_id: "mcp-" + "a".repeat(48),
    read_only: "true",
    claim_id: "claim-contract-1",
    tenant_key: "tenant-contract-1",
    ...overrides,
  };
}

test("branch owner lease has a bounded TTL, heartbeat extends it, and an expired owner cannot renew", async () => {
  const storage = makeStorage();
  const record = new TaskRecord({ storage }, {});
  const post = (path, body) => record.fetch(new Request("https://task.internal" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const owner = {
    userId: "user-1", repo: "acme/repo", taskId: "task-owner-1",
    branch: "code/task-owner-1", leaseId: "lease-owner-1", ttlMs: 30000,
  };

  assert.equal((await post("/branch-lock/acquire", { ...owner, ttlMs: 9999 })).status, 400);
  assert.equal((await post("/branch-lock/acquire", { ...owner, ttlMs: 120001 })).status, 400);
  const acquired = await post("/branch-lock/acquire", owner);
  assert.equal(acquired.status, 200);
  const lease = await acquired.json();
  assert.ok(Number.isFinite(lease.expiresAt));
  assert.ok(lease.expiresAt > Date.now());
  assert.ok(lease.expiresAt <= Date.now() + 30000);

  const originalNow = Date.now;
  let heartbeat;
  try {
    Date.now = () => originalNow() + 1000;
    heartbeat = await post("/branch-lock/heartbeat", owner);
  } finally {
    Date.now = originalNow;
  }
  assert.equal(heartbeat.status, 200);
  const renewed = await heartbeat.json();
  assert.ok(renewed.expiresAt > lease.expiresAt);

  try {
    Date.now = () => renewed.expiresAt + 1;
    const staleHeartbeat = await post("/branch-lock/heartbeat", owner);
    assert.equal(staleHeartbeat.status, 409);
    await record.alarm();
    assert.equal(await storage.get("branchOwnerLease"), undefined, "Durable Object Alarm must automatically release an expired owner");
    const takeoverOwner = { ...owner, userId: "user-2", taskId: "task-owner-2", branch: owner.branch, leaseId: "lease-owner-2" };
    const takeover = await post("/branch-lock/acquire", takeoverOwner);
    assert.equal(takeover.status, 200);
    const activeLease = await storage.get("branchOwnerLease");
    assert.equal(activeLease.leaseId, takeoverOwner.leaseId);
    assert.equal((await post("/branch-lock/heartbeat", owner)).status, 409, "expired owner cannot renew after another task takes over");
    assert.equal((await post("/branch-lock/release", owner)).status, 409, "stale owner cannot release the new owner's lease");
    assert.deepEqual(await storage.get("branchOwnerLease"), activeLease, "stale owner operations must not mutate the replacement lease");
    const release = await post("/branch-lock/release", takeoverOwner);
    assert.equal(release.status, 200);
    assert.equal(await storage.get("branchOwnerLease"), undefined);
    assert.equal(storage.getAlarm(), null, "explicit release must clear the expiry alarm");
  } finally {
    Date.now = originalNow;
  }
});

test("empty Runner event batches renew an active claim without appending fake output", async () => {
  const storage = makeStorage();
  const record = new TaskRecord({ storage }, {});
  const post = (path, body) => record.fetch(new Request("https://task.internal" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const identity = { toolCallId: "tc-heartbeat-1", claimId: "claim-heartbeat-1", userId: "user-1" };
  assert.equal((await post("/claim/register", identity)).status, 200);
  const tokenHash = "a".repeat(64);
  assert.equal((await post("/claim/accept", { ...identity, runId: 77, runCreatedAt: new Date().toISOString(), tokenHash })).status, 200);
  const heartbeat = await post("/claim/ingest", { ...identity, tokenHash, seq: 1, events: [] });
  assert.equal(heartbeat.status, 200);
  assert.deepEqual(await heartbeat.json(), { ok: true, appended: 0 });
  const claim = await storage.get("claim:" + identity.toolCallId);
  assert.equal(claim.lastBatch, 1);
  assert.equal(claim.received, 0);
});

test("Relay accepts canonical chat conversation IDs and still rejects malformed IDs", async () => {
  const relay = await readFile(new URL("../../.github/workflows/controlled-workflow-dispatch-relay.yml", import.meta.url), "utf8");
  const chatId = "chat-70a25190-0567-4c90-a5ad-d4b7ab27423f";
  const accepted = relayValidator(relay, workspaceInputs({ task_id: chatId }));
  assert.equal(accepted.ok, true, accepted.stderr);
  const rejected = relayValidator(relay, workspaceInputs({ task_id: "chat-not-a-uuid" }));
  assert.equal(rejected.ok, false);
  assert.match(rejected.stderr, /relay_task_id_invalid/);
});

test("Relay and Runner share main branch semantics: read-only main is allowed and main writes are denied", async () => {
  const relay = await readFile(new URL("../../.github/workflows/controlled-workflow-dispatch-relay.yml", import.meta.url), "utf8");
  const readOnlyMain = relayValidator(relay, workspaceInputs({ branch: "main", read_only: "true" }));
  assert.equal(readOnlyMain.ok, true, readOnlyMain.stderr);

  const mainWrite = relayValidator(relay, workspaceInputs({ branch: "main", read_only: "false" }));
  assert.equal(mainWrite.ok, false);
  assert.match(mainWrite.stderr, /relay_workspace_main_write_denied/);
});

test("Runner keeps main read-only and refuses patch application to main", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/workspace-runner.yml", import.meta.url), "utf8");
  const executor = await readFile(new URL("../../scripts/runner-execute-sandbox.mjs", import.meta.url), "utf8");
  assert.match(workflow, /runner_main_patch_denied/);
  assert.match(executor, /const readOnly = process\.env\.READ_ONLY === "true"/);
  assert.match(executor, /const readOnlyGit = new Set\(\["status", "diff", "log", "show", "rev-parse", "ls-files", "grep"\]\)/);
  assert.match(executor, /command_denied_in_readonly_mode/);
});

test("Relay rejects read-only main when the read_only contract is missing or malformed", async () => {
  const relay = await readFile(new URL("../../.github/workflows/controlled-workflow-dispatch-relay.yml", import.meta.url), "utf8");
  const missingContract = relayValidator(relay, workspaceInputs({ branch: "main", read_only: "" }));
  assert.equal(missingContract.ok, false);
  assert.match(missingContract.stderr, /relay_workspace_read_only_invalid/);
});