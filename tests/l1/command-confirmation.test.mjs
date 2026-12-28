import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { buildPendingAction } from "../../src/orchestrator/pending-action.mjs";
import {
  buildCommandConfirmationQuestion,
  commandNeedsImpactConfirmation,
  extractRollbackVersionId,
  isExplicitHighImpactConfirmation,
  isCommandExecuteIntent,
  isDeploymentCommand,
  isDryRunCommand,
} from "../../src/orchestrator/command-confirmation.mjs";
import { validateWorkspaceCommand } from "../../src/workspace/command-policy.mjs";

test("pasted dangerous commands retain a scoped pending confirmation", () => {
  const question = buildCommandConfirmationQuestion("wrangler deploy", "tianxin1300/openmanus-v2", "main");
  assert.match(question, /生产环境/);
  assert.match(question, /tianxin1300\/openmanus-v2/);
  assert.match(question, /main/);
  const pending = buildPendingAction({
    actionType: "command_confirmation",
    knownParams: { repo: "tianxin1300/openmanus-v2", branch: "main", command: "wrangler deploy" },
    missingSlots: ["action"], question,
  });
  assert.equal(pending.knownParams.command, "wrangler deploy");
  assert.equal(commandNeedsImpactConfirmation("wrangler deploy"), true);
  assert.equal(isDeploymentCommand("wrangler rollback 84eb57fd-7159-49a7-93b6-2b6bb24fe7f5"), true);
  assert.equal(extractRollbackVersionId("wrangler rollback 84eb57fd-7159-49a7-93b6-2b6bb24fe7f5 --name openmanus-v2"), "84eb57fd-7159-49a7-93b6-2b6bb24fe7f5");
  assert.equal(commandNeedsImpactConfirmation("mv docs/old.md docs/archive.md"), true);
  assert.equal(commandNeedsImpactConfirmation("cp config.json config.bak.json"), true);
});

test("Wrangler deploy dry-run is not a production deployment and can only run as the exact terminal preview", () => {
  const command = "npx --yes wrangler@4 deploy --dry-run";
  assert.equal(isDryRunCommand(command), true);
  assert.equal(isDryRunCommand("wrangler deploy --dry-run"), true);
  assert.equal(isDeploymentCommand("wrangler deploy --dry-run"), false);
  assert.equal(isDeploymentCommand(command), false);
  assert.equal(commandNeedsImpactConfirmation(command), false);
  assert.doesNotMatch(buildCommandConfirmationQuestion(command, "tianxin1300/openmanus-v2", "code/test"), /生产环境|生产部署队列/);
  assert.equal(validateWorkspaceCommand(command).ok, true);
  assert.equal(validateWorkspaceCommand("npx --yes wrangler@4 deploy").ok, false);
  assert.equal(validateWorkspaceCommand("npx --yes wrangler@4 deploy --dry-run --name other-worker").ok, false);
});

test("rollback commands are routed through the production deployment workflow, never Workspace Runner", async () => {
  const [running, execution, deploy, workflow] = await Promise.all([
    readFile(new URL("../../src/orchestrator/running-message.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../src/orchestrator/command-execution.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../src/orchestrator/deploy.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
  ]);
  assert.match(running, /queueApprovedExecutionPatch/);
  assert.match(execution, /rollbackRuntimeManual/);
  assert.match(deploy, /mode: "rollback-manual"/);
  assert.match(deploy, /target_version_id/);
  assert.match(workflow, /TARGET_VERSION_ID/);
  assert.match(workflow, /npx --yes wrangler@4 rollback/);
  assert.match(workflow, /Run authenticated production smoke checks after rollback/);
});

test("dangerous command execution requires an explicit second confirmation", () => {
  assert.equal(isExplicitHighImpactConfirmation("确认影响并执行"), true);
  assert.equal(isCommandExecuteIntent("确认影响并执行"), true);
  assert.equal(isCommandExecuteIntent("确认改走应用内生产部署队列"), true);
  assert.equal(isExplicitHighImpactConfirmation("执行"), false);
  assert.equal(isExplicitHighImpactConfirmation("好"), false);
});
