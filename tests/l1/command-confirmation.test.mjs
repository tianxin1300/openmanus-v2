import test from "node:test";
import assert from "node:assert/strict";
import { buildPendingAction } from "../../src/orchestrator/pending-action.mjs";
import {
  buildCommandConfirmationQuestion,
  commandNeedsImpactConfirmation,
  extractRollbackVersionId,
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
  assert.equal(isDeploymentCommand("wrangler rollback 84eb57fd-7159-49a7-93b6-2b6bb24fe7f5"), true);
  assert.equal(extractRollbackVersionId("wrangler rollback 84eb57fd-7159-49a7-93b6-2b6bb24fe7f5 --name openmanus-v2"), "84eb57fd-7159-49a7-93b6-2b6bb24fe7f5");
  assert.equal(commandNeedsImpactConfirmation("mv docs/old.md docs/archive.md"), true);
  assert.equal(commandNeedsImpactConfirmation("cp config.json config.bak.json"), true);
});

test("dangerous command execution requires an explicit second confirmation", () => {
  assert.equal(isExplicitHighImpactConfirmation("确认影响并执行"), true);
  assert.equal(isCommandExecuteIntent("确认影响并执行"), true);
  assert.equal(isCommandExecuteIntent("确认改走应用内生产部署队列"), true);
  assert.equal(isExplicitHighImpactConfirmation("执行"), false);
  assert.equal(isExplicitHighImpactConfirmation("好"), false);
});
