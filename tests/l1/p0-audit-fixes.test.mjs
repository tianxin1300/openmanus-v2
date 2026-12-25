import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getRuntimeStatus } from "../../src/orchestrator/deploy.mjs";
import { statusColorKey } from "../../frontend/js/home.mjs";
import { renderProgress } from "../../frontend/js/progress.mjs";
import { runTaskApprove, runTaskDeploy, runAuditRecover } from "../../frontend/js/task-actions.mjs";
import { cancelTask } from "../../src/orchestrator/tasks.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";

const REPO = "tianxin1300/openmanus-v2";

function fakeElement(initial = {}) {
  return {
    hidden: false,
    disabled: false,
    textContent: "",
    className: "",
    href: "",
    dataset: {},
    style: {},
    attrs: {},
    children: [],
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    querySelector() { return null; },
    addEventListener() {},
    ...initial,
  };
}

function fakePanel() {
  const map = new Map([
    ["#progress-step", fakeElement()],
    ["#progress-badge", fakeElement()],
    ["#progress-count", fakeElement()],
    ["#progress-details", fakeElement()],
    ["#progress-task-id", fakeElement()],
    ["#progress-pr", fakeElement()],
    ["#progress-fill", fakeElement()],
    [".progress-track", fakeElement()],
    ["#progress-idle-hint", fakeElement()],
    ["#progress-error", fakeElement()],
    ["#progress-list", fakeElement()],
    ["#expand-progress", fakeElement()],
    ["#cancel-task", fakeElement()],
    ["#task-actions", fakeElement()],
    ["#show-diff", fakeElement()],
    ["#approve-task", fakeElement()],
    ["#approve-cancel", fakeElement()],
    ["#deploy-task", fakeElement()],
  ]);
  return {
    hidden: true,
    dataset: {},
    querySelector(sel) { return map.get(sel) || null; },
  };
}

test("P0-1: app and automatic deployment channels share the same serialized production workflow", async () => {
  const [deploySrc, workflow, wrangler] = await Promise.all([
    readFile(new URL("../../src/orchestrator/deploy.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
    readFile(new URL("../../wrangler.toml", import.meta.url), "utf8"),
  ]);
  assert.match(deploySrc, /target_workflow:\s*"ci\.yml"/);
  assert.match(deploySrc, /mode = "deploy-manual"/);
  assert.match(deploySrc, /mode:\s*String\(mode\)/);
  assert.match(deploySrc, /target_version_id:\s*String\(targetVersionId/);
  assert.match(deploySrc, /source:\s*"task-deploy"/);
  assert.match(deploySrc, /source:\s*"app-manual"/);
  assert.doesNotMatch(deploySrc, /buildDeployMetadata|wrangler@4 deploy/);
  assert.match(workflow, /- deploy-manual/);
  assert.match(workflow, /group:\s*deploy-production/);
  assert.match(workflow, /inputs\.mode == 'deploy-manual'/);
  assert.match(workflow, /DEPLOY_SOURCE_LABEL:/);
  assert.match(workflow, /run-name:.*inputs\.task_id/);
  assert.match(workflow, /Worker Version: \$\{candidate_version\}/);
  assert.match(wrangler, /new_sqlite_classes\s*=\s*\["TaskRecord",\s*"AuditRecord"\]/);
  assert.match(wrangler, /tag\s*=\s*"github-app-connections-v1"[\s\S]*?new_sqlite_classes\s*=\s*\["ConnectionRecord"\]/);

  const principal = { userId: "u1", tenantId: "u1", actorId: "u1", authType: "access_jwt" };
  const resMissing = await getRuntimeStatus({ TASKS: {}, AUDIT: {}, ASSETS: {}, MY_GITHUB_MCP: {} }, principal);
  assert.equal((await resMissing.json()).bindings.connectionsDo, false);
  const resPresent = await getRuntimeStatus({ TASKS: {}, CONNECTIONS: {}, AUDIT: {}, ASSETS: {}, MY_GITHUB_MCP: {}, MCP_DISPATCH_TOKEN: "configured" }, principal);
  const presentBody = await resPresent.json();
  assert.equal(presentBody.bindings.connectionsDo, true);
  assert.equal(presentBody.bindings.deployDispatch, true);
});

test("P0-2: 503 audit_partial never masquerades as merge/deploy failure; progress/home show warning state", async () => {
  const [apiSrc, i18nSrc] = await Promise.all([
    readFile(new URL("../../frontend/js/api.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../frontend/js/i18n.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(apiSrc, /\/evidence\?repo=/);
  assert.match(apiSrc, /\/api\/evidence\?/);
  assert.match(apiSrc, /\/audit\/recover\?repo=/);
  assert.match(apiSrc, /err\.status = response\.status/);
  assert.match(i18nSrc, /partialDelivered:\s*"部分交付"/);
  assert.match(i18nSrc, /auditRecoverBtn:\s*"恢复审计"/);

  const task = { taskId: "t-partial", repo: REPO, status: "AWAITING_APPROVAL", pr: { number: 63, url: "https://github.com/x/y/pull/63" } };
  const painted = [];
  const msgs = [];
  const err503 = Object.assign(new Error("PR merged, audit failed"), {
    status: 503,
    code: "audit_partial",
    data: { status: "PARTIALLY_DELIVERED", mergeSha: "abc12345", message: "audit_do_timeout", auditRecovery: { state: "partial", pendingEvents: [{ type: "git.pr.merged" }], attempts: 1 } },
  });
  await runTaskApprove({
    api: { approve: async () => { throw err503; }, task: async () => ({ ...task, status: "PARTIALLY_DELIVERED", auditState: "partial" }) },
    task,
    approveBtn: fakeElement(),
    approveCancelBtn: fakeElement(),
    resetApproveArm: () => {},
    notifiedStates: new Set(),
    addMessage: (_r, text) => msgs.push(text),
    paint: (t) => painted.push(t),
  });
  assert.equal(painted[0].status, "PARTIALLY_DELIVERED");
  assert.equal(painted[0].auditState, "partial");
  assert.equal(painted[0].error, "");
  assert.doesNotMatch(msgs[0], /合并失败/);

  const deployPainted = [];
  const deployMsgs = [];
  await runTaskDeploy({
    api: { deploy: async () => { throw err503; }, task: async () => ({ ...task, status: "PARTIALLY_DELIVERED", auditState: "partial" }) },
    task,
    deployBtn: fakeElement(),
    addMessage: (_r, text) => deployMsgs.push(text),
    paint: (t) => deployPainted.push(t),
  });
  assert.equal(deployPainted[0].status, "PARTIALLY_DELIVERED");
  assert.doesNotMatch(deployMsgs[0], /部署失败/);

  let recoverCalled = false;
  const recPainted = [];
  await runAuditRecover({
    api: {
      recoverAudit: async () => { recoverCalled = true; return { status: "DELIVERED", auditState: "complete" }; },
      task: async () => ({ ...task, status: "DELIVERED", auditState: "complete" }),
    },
    task: { ...task, status: "PARTIALLY_DELIVERED", auditState: "partial" },
    addMessage: () => {},
    paint: (t) => recPainted.push(t),
    btn: fakeElement(),
  });
  assert.equal(recoverCalled, true);
  assert.equal(recPainted[0].status, "DELIVERED");

  const panel = fakePanel();
  renderProgress(panel, { ...task, status: "PARTIALLY_DELIVERED", auditState: "partial", steps: [] }, true);
  assert.equal(panel.dataset.state, "warning");
  assert.equal(statusColorKey({ status: "PARTIALLY_DELIVERED" }), "warning");
  assert.equal(statusColorKey({ status: "DELIVERED", auditState: "partial" }), "warning");
});

test("P0-3: cancelTask rejects PARTIALLY_DELIVERED and BLOCKED; runner guards all terminal states and calls nextOpPatch", async () => {
  for (const status of ["PARTIALLY_DELIVERED", "BLOCKED"]) {
    const taskRecord = { taskId: "t-" + status, userId: "user-1", repo: REPO, status };
    const env = {
      ...githubAppTestBindings(),
      AUTH_ALLOWED_REPOS: REPO,
      TASKS: {
        idFromName: (n) => n,
        get: () => ({
          fetch: async () => Response.json(taskRecord),
        }),
      },
    };
    const user = { userId: "user-1", tenantId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };
    const url = new URL(`https://example.workers.dev/api/tasks/${taskRecord.taskId}/cancel?repo=${encodeURIComponent(REPO)}`);
    const res = await cancelTask(taskRecord.taskId, url, env, user);
    assert.equal(res.status, 409, status + " must not be cancellable");
    assert.equal((await res.json()).error, "task_not_cancellable");
  }

  const runnerSrc = await readFile(new URL("../../src/orchestrator/runner.mjs", import.meta.url), "utf8");
  assert.match(runnerSrc, /if \(latest && !RESUME_STOP_STATES\.has\(latest\.status\)\)/);
  assert.doesNotMatch(runnerSrc, /!\["CANCELLED", "FAILED"\]\.includes\(latest\.status\)/);
  const opCalls = runnerSrc.match(/nextOpPatch\(/g) || [];
  assert.ok(opCalls.length >= 8, "expected nextOpPatch to be wired across runner stages, got " + opCalls.length);
});
