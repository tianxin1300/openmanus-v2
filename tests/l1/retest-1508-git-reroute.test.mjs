import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord } from "../../src/workflow/task-store.mjs";
import { runChatToolLoop } from "../../src/orchestrator/tool-loop.mjs";
import { commandPolicyHumanMessage, isServerOwnedGitCommand } from "../../src/workspace/command-policy.mjs";

const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };
const SPECS = [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: { repo: { type: "string" } } } }];

function makeEnv() {
  const envRef = { env: null };
  const objects = new Map();
  const TASKS = {
    idFromName: (k) => k,
    get(key) {
      if (!objects.has(key)) {
        const values = new Map();
        const state = { storage: {
          async get(n) { return values.has(n) ? structuredClone(values.get(n)) : undefined; },
          async put(n, v) { values.set(n, structuredClone(v)); },
          async list(o = {}) { const p = o.prefix || ""; return new Map([...values.entries()].filter(([k]) => k.startsWith(p)).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, structuredClone(v)])); },
          async setAlarm() {}, async deleteAlarm() {},
        } };
        objects.set(key, { state, instance: null });
      }
      const e = objects.get(key);
      return { fetch(input, init) { if (!e.instance) e.instance = new TaskRecord(e.state, envRef.env); return e.instance.fetch(input instanceof Request ? input : new Request(input, init)); } };
    },
  };
  envRef.env = { ...githubAppTestBindings([REPO]), TASKS, AUDIT: { idFromName: (k) => k, get: () => ({ fetch: async () => Response.json({ ok: true }) }) } };
  return envRef.env;
}

async function runWithProvider(id, provider) {
  const env = makeEnv();
  const thread = { taskId: id, userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  return runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread, provider,
    message: "新建 docs/retest-1228-delay2.md 并提交报分支+SHA",
    persist: async ({ reply, kind, pendingAction }) => ({ ...thread, reply, kind, pendingAction }),
    listSpecs: async () => SPECS,
    callTool: async () => ({ content: [{ type: "text", text: "{}" }] }),
  });
}

test("15:08 git commit in batch converges to one card instead of whole-batch rejection", async () => {
  const provider = { lastUsed: { provider: "stub", model: "stub-1" }, async completeDetailed() {
    return { text: "", tool_calls: [{ id: "tc1", name: "workspace_exec", arguments: {
      commands: ["git add docs/retest-1228-delay2.md", "git commit -m delay2"],
      fileWrites: [{ path: "docs/retest-1228-delay2.md", content: "delay2" }],
    } }] };
  } };
  const res = await runWithProvider("chat-1508-converge", provider);
  assert.ok(res.approvalCard, "card must be generated");
  assert.equal(res.pendingAction.knownParams.fileWrites[0].path, "docs/retest-1228-delay2.md");
  assert.deepEqual(res.pendingAction.knownParams.commands, ["git status"]);
});

test("15:08 model text refusal under write intent regroups same turn and cards", async () => {
  let calls = 0;
  const provider = { lastUsed: { provider: "stub", model: "stub-1" }, async completeDetailed(messages) {
    calls += 1;
    if (calls === 1) return { text: "当前工具限制不允许直接执行 git commit，因此无法完成文件提交。", tool_calls: [] };
    assert.ok(messages.some((m) => String(m.content || "").includes("[服务端重组指令]")));
    return { text: "", tool_calls: [{ id: "tc2", name: "workspace_exec", arguments: {
      commands: ["git status"], fileWrites: [{ path: "docs/retest-1228-delay2.md", content: "delay2" }],
    } }] };
  } };
  const res = await runWithProvider("chat-1508-regroup", provider);
  assert.equal(calls, 2);
  assert.ok(res.approvalCard, "card after regroup");
});

test("15:08 git hard-reject carries reroute instruction", () => {
  assert.equal(isServerOwnedGitCommand("git commit -m x"), true);
  assert.equal(isServerOwnedGitCommand("git status"), false);
  const msg = commandPolicyHumanMessage("git_subcommand_not_allowlisted:commit", "git commit -m x");
  assert.match(msg, /fileWrites/);
  assert.match(msg, /不要以拒绝收尾/);
});
