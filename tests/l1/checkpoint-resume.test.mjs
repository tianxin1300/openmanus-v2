import test from "node:test";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import assert from "node:assert/strict";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { executeCodeTask } from "../../src/orchestrator/runner.mjs";

const REPO = "tianxin1300/openmanus-v2";
const TASK_ID = "1234567890abcdef1234567890abcdef";
const BASE_SHA = "1".repeat(40);
const STEP1_SHA = "2".repeat(40);
const STEP2_SHA = "3".repeat(40);
const TREE_SHA = "4".repeat(40);
const RUN_URL = "https://github.com/" + REPO + "/actions/runs/9001";

function createMemoryDoState() {
  const store = new Map();
  let alarmAt = null;
  return {
    storage: {
      async get(k) { return store.has(k) ? structuredClone(store.get(k)) : undefined; },
      async put(k, v) { store.set(k, structuredClone(v)); },
      async setAlarm(ts) { alarmAt = ts; },
      async deleteAlarm() { alarmAt = null; },
    },
    getAlarmAt: () => alarmAt,
  };
}

function makeTaskFixture() {
  return {
    taskId: TASK_ID,
    userId: "user-resume-test",
    repo: REPO,
    correlationId: "corr-resume-1",
    status: "CONTEXT_BOUND",
    version: 1,
    instruction: "Create docs/one.md and update README.md across two steps",
    messages: [{ role: "user", content: "Create docs/one.md and update README.md" }],
    steps: [
      { id: "step-1", title: "Create docs/one.md", status: "pending", source: "model" },
      { id: "step-2", title: "Update README.md", status: "pending", source: "model" },
      { id: "server-verification", title: "服务端验证", status: "pending", source: "server" },
      { id: "server-pr", title: "创建 Pull Request", status: "pending", source: "server" },
      { id: "server-approval", title: "等待审批", status: "pending", source: "server" },
    ],
    diff: [],
    branch: null,
    pr: null,
    error: null,
    executionContext: {
      version: "v1",
      identity: {
        tenantId: "user-resume-test",
        userId: "user-resume-test",
        actorId: "user-resume-test",
      },
      authorization: {
        capabilitySet: [
          "task:read",
          "task:advance",
          "audit:append",
          "provider:invoke",
          "github:read",
          "github:branch:create",
          "github:file:write",
          "github:checks:read",
          "github:pr:create",
        ],
        resourceScope: {
          tenantId: "user-resume-test",
          projectId: REPO,
          resourceId: TASK_ID,
        },
      },
    },
  };
}

test("alarm resumes from 3 interrupts without redoing completed nodes and creates only 1 PR", async () => {
  const doState = createMemoryDoState();
  const auditEvents = [];
  const toolCalls = [];
  const files = new Map([["README.md", "before\n"]]);
  const prs = [];
  let branchCreated = false;
  let headSha = BASE_SHA;

  let hitCheckpoint1 = null;
  let hitCheckpoint2 = null;
  let hitCheckpoint3 = null;
  const pCheckpoint1 = new Promise((r) => { hitCheckpoint1 = r; });
  const pCheckpoint2 = new Promise((r) => { hitCheckpoint2 = r; });
  const pCheckpoint3 = new Promise((r) => { hitCheckpoint3 = r; });
  const releasers = [];

  function pauseForSimulatedEviction(onHit) {
    onHit();
    return new Promise((_, reject) => {
      releasers.push(() => reject(new Error("task_cancelled")));
    });
  }

  function makeEnv(attempt) {
    return {
      ...githubAppTestBindings(["tianxin1300/openmanus-v2"]),
      MCP_DISPATCH_TOKEN: "test-mcp-token",
      TASKS: {
        idFromName() { return "singleton-task"; },
        get() {
          return {
            fetch(url, init) {
              return new TaskRecord(doState, makeEnv(attempt)).fetch(new Request(url, init));
            },
          };
        },
      },
      AUDIT: {
        idFromName() { return "singleton-audit"; },
        get() {
          return {
            async fetch(url, init) {
              const ev = await new Request(url, init).json();
              auditEvents.push({ attempt, type: ev.type, payload: ev.payload });
              return Response.json({ ok: true }, { status: 201 });
            },
          };
        },
      },
      MY_GITHUB_MCP: {
        async fetch(request) {
          const rpc = await request.json();
          const { name, arguments: args } = rpc.params;
          toolCalls.push({ attempt, name, args });
          let result;
          if (name === "get_branch") {
            if (args.branch === "main") {
              result = { name: "main", commit: { sha: BASE_SHA } };
            } else if (!branchCreated) {
              result = { name: args.branch, commit: { sha: null } };
            } else {
              result = { name: args.branch, commit: { sha: headSha } };
            }
          } else if (name === "create_branch") {
            branchCreated = true;
            headSha = BASE_SHA;
            result = { ref: "refs/heads/" + args.branch, head_sha: BASE_SHA };
          } else if (name === "get_commit") {
            result = { sha: args.ref, tree: { sha: TREE_SHA } };
          } else if (name === "get_tree") {
            result = {
              truncated: false,
              tree: [...files.entries()].map(([p, c]) => ({ type: "blob", path: p, size: c.length, sha: "e".repeat(40) })),
            };
          } else if (name === "get_file") {
            result = files.get(args.path);
          } else if (name === "create_file") {
            files.set(args.path, args.content);
            headSha = STEP1_SHA;
            result = { head_sha: STEP1_SHA };
          } else if (name === "patch_file") {
            const cur = files.get(args.path);
            files.set(args.path, cur.replace(args.search, args.replace));
            headSha = STEP2_SHA;
            result = { head_sha: STEP2_SHA };
          } else if (name === "list_runs") {
            result = { workflow_runs: [{ id: 9001, head_sha: STEP2_SHA, status: "completed", conclusion: "success", html_url: RUN_URL }] };
          } else if (name === "list_run_jobs") {
            result = { jobs: [{ id: 1, name: "l1-guardrails", status: "completed", conclusion: "success" }] };
          } else if (name === "list_prs") {
            if (attempt === 2) {
              return pauseForSimulatedEviction(hitCheckpoint2);
            }
            const headBranch = String(args.head || "").split(":").pop();
            result = prs.filter((p) => p.head?.ref === headBranch && (!args.base || p.base?.ref === args.base));
          } else if (name === "create_pr") {
            const created = {
              number: 77 + prs.length,
              html_url: "https://github.com/" + REPO + "/pull/" + (77 + prs.length),
              state: "open",
              head: { ref: args.head, sha: headSha },
              base: { ref: args.base || "main", sha: BASE_SHA },
            };
            prs.push(created);
            if (attempt === 3) {
              return pauseForSimulatedEviction(hitCheckpoint3);
            }
            result = created;
          } else {
            throw new Error("unexpected_tool:" + name);
          }
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] },
          });
        },
      },
    };
  }

  function makeProvider(attempt) {
    let calls = 0;
    return {
      lastUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
      async complete(messages) {
        calls += 1;
        const userPayload = JSON.parse(messages[1].content);
        const stepId = userPayload.currentStep.id;
        if (attempt === 1 && stepId === "step-2") {
          return pauseForSimulatedEviction(hitCheckpoint1);
        }
        if (stepId === "step-1") {
          if (calls === 1) return JSON.stringify({ readPaths: [] });
          return JSON.stringify({
            patches: [{ action: "create", path: "docs/one.md", content: "# One\n" }],
            summary: "Added docs/one.md",
          });
        }
        if (stepId === "step-2") {
          if (userPayload.repositoryFiles) return JSON.stringify({ readPaths: ["README.md"] });
          return JSON.stringify({
            patches: [{ action: "patch", path: "README.md", search: "before", replace: "after" }],
            summary: "Updated README.md",
          });
        }
        throw new Error("unexpected_step_invocation:" + stepId);
      },
    };
  }

  await doState.storage.put("task", makeTaskFixture());
  const pausedRuns = [];

  try {
    // Attempt 1: runs plan -> branch -> step-1, pauses at Checkpoint 1 (step-2).
    const env1 = makeEnv(1);
    const run1 = executeCodeTask(env1, await doState.storage.get("task"), makeProvider(1));
    pausedRuns.push(run1);
    await pCheckpoint1;
    const snap1 = await doState.storage.get("task");
    assert.equal(snap1.status, "EXECUTING");
    assert.equal(snap1.steps.find((s) => s.id === "step-1").status, "completed");
    assert.equal(snap1.headSha, STEP1_SHA);

    // Attempt 2: resumes EXECUTING at step-2 -> waitForChecks -> pauses at Checkpoint 2 (before PR).
    const env2 = makeEnv(2);
    const run2 = executeCodeTask(env2, await doState.storage.get("task"), makeProvider(2));
    pausedRuns.push(run2);
    await pCheckpoint2;
    const snap2 = await doState.storage.get("task");
    assert.equal(snap2.status, "VERIFYING");
    assert.equal(snap2.steps.find((s) => s.id === "server-verification").status, "completed");
    assert.equal(snap2.ci.runUrl, RUN_URL);
    assert.equal(snap2.pr, null);

    // Attempt 3: resumes VERIFYING -> skips completed steps/CI -> creates PR #77 -> pauses at Checkpoint 3 (before save).
    const env3 = makeEnv(3);
    const run3 = executeCodeTask(env3, await doState.storage.get("task"), makeProvider(3));
    pausedRuns.push(run3);
    await pCheckpoint3;
    const snap3 = await doState.storage.get("task");
    assert.equal(snap3.status, "VERIFYING");
    assert.equal(snap3.pr, null);
    assert.equal(prs.length, 1);

    // Attempt 4: resumes VERIFYING -> list_prs finds PR #77 -> reuses PR #77 -> AWAITING_APPROVAL.
    const env4 = makeEnv(4);
    await executeCodeTask(env4, await doState.storage.get("task"), makeProvider(4));
    const snap4 = await doState.storage.get("task");
    assert.equal(snap4.status, "AWAITING_APPROVAL");
    assert.deepEqual(snap4.pr, { number: 77, url: "https://github.com/" + REPO + "/pull/77", state: "open", merged: false, mergeSha: null });
    assert.equal(snap4.steps.find((s) => s.id === "server-pr").status, "completed");
    assert.equal(snap4.steps.find((s) => s.id === "server-approval").status, "in_progress");

    // Attempt 5: TaskRecord.alarm() on AWAITING_APPROVAL is a no-op.
    const countBeforeNoop = toolCalls.length;
    await new TaskRecord(doState, makeEnv(5)).alarm();
    assert.equal(toolCalls.length, countBeforeNoop);

    // Assert zero duplicate work and strictly ONE PR across all 3 breakpoint resumes.
    assert.equal(toolCalls.filter((c) => c.name === "create_branch").length, 1);
    assert.equal(toolCalls.filter((c) => c.name === "create_file").length, 1);
    assert.equal(toolCalls.filter((c) => c.name === "patch_file").length, 1);
    assert.equal(toolCalls.filter((c) => c.name === "list_runs").length, 1);
    assert.equal(toolCalls.filter((c) => c.name === "create_pr").length, 1);
    assert.equal(prs.length, 1);
    assert.equal(auditEvents.some((e) => e.type === "git.pr.reused" && e.payload.prNumber === 77), true);
  } finally {
    for (const release of releasers) release();
    await Promise.allSettled(pausedRuns);
  }
});

test("TaskRecord.alarm() directly resumes from VERIFYING checkpoint and reuses existing open PR", async () => {
  const doState = createMemoryDoState();
  const baseTask = makeTaskFixture();
  baseTask.status = "VERIFYING";
  baseTask.branch = "code/task-" + TASK_ID.slice(0, 12);
  baseTask.baseSha = BASE_SHA;
  baseTask.headSha = STEP2_SHA;
  baseTask.diff = [{ path: "docs/one.md", status: "added", before: "", after: "# One\n" }];
  baseTask.ci = { runId: 9001, runUrl: RUN_URL, artifacts: [] };
  baseTask.steps = baseTask.steps.map((s) => {
    if (s.source === "model" || s.id === "server-verification") return { ...s, status: "completed" };
    return s;
  });
  await doState.storage.put("task", baseTask);

  const calls = [];
  const env = {
    ...githubAppTestBindings(["tianxin1300/openmanus-v2"]),
    PROVIDER: "groq",
    AI_API_KEY: "unused-fixture",
    MCP_DISPATCH_TOKEN: "test-mcp-token",
    TASKS: {
      idFromName() { return "singleton-task"; },
      get() {
        return { fetch(url, init) { return new TaskRecord(doState, env).fetch(new Request(url, init)); } };
      },
    },
    AUDIT: {
      idFromName() { return "singleton-audit"; },
      get() { return { async fetch() { return Response.json({ ok: true }, { status: 201 }); } }; },
    },
    MY_GITHUB_MCP: {
      async fetch(request) {
        const rpc = await request.json();
        const { name } = rpc.params;
        calls.push(name);
        if (name === "list_prs") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{
                type: "text",
                text: JSON.stringify([{
                  number: 88,
                  html_url: "https://github.com/" + REPO + "/pull/88",
                  state: "open",
                  head: { ref: baseTask.branch, sha: STEP2_SHA },
                  base: { ref: "main", sha: BASE_SHA },
                }]),
              }],
            },
          });
        }
        throw new Error("unexpected_tool_on_alarm_resume:" + name);
      },
    },
  };

  await new TaskRecord(doState, env).alarm();
  const after = await doState.storage.get("task");
  assert.equal(after.status, "AWAITING_APPROVAL");
  assert.deepEqual(after.pr, { number: 88, url: "https://github.com/" + REPO + "/pull/88", state: "open", merged: false, mergeSha: null });
  assert.deepEqual(calls, ["list_prs"]);
});
