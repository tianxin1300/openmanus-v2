import test from "node:test";
import assert from "node:assert/strict";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, getTaskRecord } from "../../src/workflow/task-store.mjs";
import { syncPendingDeployment, scheduleDeployFollowUpAlarm, deployRuntimeManual } from "../../src/orchestrator/deploy.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

function makeEnv(taskId, jobLogs = null) {
  const envRef = { env: null };
  const objects = new Map();
  const alarms = [];
  const TASKS = {
    idFromName: (key) => key,
    get(key) {
      if (!objects.has(key)) {
        const values = new Map();
        const state = { storage: {
          async get(name) { return values.has(name) ? structuredClone(values.get(name)) : undefined; },
          async put(name, value) { values.set(name, structuredClone(value)); },
          async setAlarm(value) { alarms.push(value); },
          async deleteAlarm() {},
        } };
        objects.set(key, { state, instance: null });
      }
      const entry = objects.get(key);
      return { fetch(input, init) {
        if (!entry.instance) entry.instance = new TaskRecord(entry.state, envRef.env);
        const request = input instanceof Request ? input : new Request(input, init);
        return entry.instance.fetch(request);
      } };
    },
  };
  const versionId = "84eb57fd-7159-49a7-93b6-2b6bb24fe7f5";
  const deploymentId = "58697dd5-eb40-4adf-9edc-4474aaa8f66a";
  const MY_GITHUB_MCP = {
    async fetch(request) {
      const rpc = await request.json();
      const name = rpc.params.name;
      const data = name === "list_runs"
        ? { workflow_runs: [{ id: 771, event: "workflow_dispatch", display_title: "手动部署 " + taskId, head_sha: "newer-main-sha", created_at: new Date(Date.now() - 5000).toISOString(), status: "completed", conclusion: "success", html_url: "https://github.com/tianxin1300/openmanus-v2/actions/runs/771" }] }
        : name === "list_run_jobs"
          ? { jobs: [{ id: 991, name: "deploy", status: "completed", conclusion: "success" }] }
          : name === "get_job_logs"
            ? { logs: jobLogs ?? ("candidate_version_id=" + versionId + "\ncandidate_deployment_id=" + deploymentId + "\ncandidate_traffic_percent=73\nProduction smoke PASS; candidate remains active.") }
            : {};
      return Response.json({
        jsonrpc: "2.0", id: rpc.id,
        result: { content: [{ type: "text", text: JSON.stringify(data) }] },
      });
    },
  };
  envRef.env = {
    ...githubAppTestBindings(["tianxin1300/openmanus-v2"]),
    TASKS, MY_GITHUB_MCP, MCP_DISPATCH_TOKEN: "test-dispatch-token",
    AUDIT: { idFromName: (key) => key, get: () => ({ fetch: async () => Response.json({ ok: true }) }) },
    CF_VERSION_METADATA: { id: versionId, timestamp: new Date().toISOString() },
  };
  return { env: envRef.env, alarms };
}

test("task deployment polling correlates the unique workflow run and records its verified production Version", async () => {
  const taskId = "task-deploy-async-0001";
  const { env } = makeEnv(taskId);
  const task = {
    taskId, userId: "user-1", repo: "tianxin1300/openmanus-v2", branch: "code/example",
    status: "DELIVERED", version: 1, createdAt: new Date(Date.now() - 60000).toISOString(),
    steps: [], messages: [], deployStatus: "pending", deploySource: "task-deploy",
    deployRequestedAt: new Date(Date.now() - 10000).toISOString(),
    deployExpectedMergeSha: "older-merge-sha",
  };
  await createTaskRecord(env, task);
  const saved = await getTaskRecord(env, task.userId, task.repo, task.taskId);
  const updated = await syncPendingDeployment(env, saved);
  assert.equal(updated.deployStatus, "completed");
  assert.equal(updated.deployedVersionId, "84eb57fd-7159-49a7-93b6-2b6bb24fe7f5");
  assert.equal(updated.deployDeploymentId, "58697dd5-eb40-4adf-9edc-4474aaa8f66a");
  assert.equal(updated.deployTrafficPercent, 73);
  assert.equal(updated.deployRunId, 771);
  assert.match(updated.deployRunUrl, /actions\/runs\/771/);
});

test("manual deployment writes its source and pending tracking fields back to the merged task card", async () => {
  const taskId = "task-manual-deploy-linked";
  const { env, alarms } = makeEnv(taskId);
  const task = { taskId, userId: "user-1", repo: "tianxin1300/openmanus-v2", status: "DELIVERED", version: 1,
    mergeSha: "merge-sha-123", needsDeploy: true, steps: [], messages: [], createdAt: new Date().toISOString() };
  await createTaskRecord(env, task);
  const response = await deployRuntimeManual(new Request("https://v2.example/api/runtime/deploy", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: task.repo, taskId }),
  }), env, { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" });
  assert.equal(response.status, 202);
  const saved = await getTaskRecord(env, task.userId, task.repo, taskId);
  assert.equal(saved.deployStatus, "pending");
  assert.equal(saved.deploySource, "app-manual");
  assert.equal(saved.deployExpectedMergeSha, task.mergeSha);
  assert.ok(saved.deployRequestedAt);
  assert.match(saved.deployRunUrl, /actions\/workflows\/ci\.yml/);
  assert.equal(alarms.length, 1);
});

test("deployment polling never substitutes the currently active runtime version for missing task run evidence", async () => {
  const taskId = "task-deploy-no-evidence-0001";
  const { env } = makeEnv(taskId, "Production smoke PASS; no candidate identifiers.");
  const task = {
    taskId, userId: "user-1", repo: "tianxin1300/openmanus-v2", branch: "code/example",
    status: "DELIVERED", version: 1, createdAt: new Date(Date.now() - 1200000).toISOString(),
    steps: [], messages: [], deployStatus: "pending", deploySource: "task-deploy",
    deployRequestedAt: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
    deployExpectedMergeSha: "merge-sha-with-no-run-evidence",
  };
  await createTaskRecord(env, task);
  const saved = await getTaskRecord(env, task.userId, task.repo, task.taskId);
  const updated = await syncPendingDeployment(env, saved);
  assert.equal(updated.deployStatus, "unconfirmed");
  assert.equal(updated.deployedVersionId, undefined);
  assert.equal(updated.deploySource, "task-deploy");
  assert.match(updated.deployError, /部署结果未确认/);
  assert.match(updated.deployError, /未使用当前生产 Version/);
});

test("deployment alarm only schedules while a task is awaiting production reconciliation", async () => {
  const { alarms } = makeEnv("task-deploy-alarm-0001");
  const state = { storage: { async setAlarm(value) { alarms.push(value); } } };
  await scheduleDeployFollowUpAlarm(state, { deployStatus: "pending" });
  assert.equal(alarms.length, 1);
  await scheduleDeployFollowUpAlarm(state, { deployStatus: "completed" });
  assert.equal(alarms.length, 1);
});
