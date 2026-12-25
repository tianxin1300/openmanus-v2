import test from "node:test";
import assert from "node:assert/strict";
import { buildPendingAction } from "../../src/orchestrator/pending-action.mjs";
import {
  buildCommandConfirmationQuestion,
  commandNeedsImpactConfirmation,
  isExplicitHighImpactConfirmation,
  isCommandExecuteIntent,
  isDeploymentCommand,
} from "../../src/orchestrator/command-confirmation.mjs";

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
  assert.equal(isDeploymentCommand("wrangler rollback --deployment-id abc"), true);
});

test("dangerous command execution requires an explicit second confirmation", () => {
  assert.equal(isExplicitHighImpactConfirmation("确认影响并执行"), true);
  assert.equal(isCommandExecuteIntent("确认影响并执行"), true);
  assert.equal(isExplicitHighImpactConfirmation("执行"), false);
  assert.equal(isExplicitHighImpactConfirmation("好"), false);
});
