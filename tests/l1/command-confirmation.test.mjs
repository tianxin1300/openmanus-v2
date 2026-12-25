import test from "node:test";
import assert from "node:assert/strict";
import { buildPendingAction, resolvePendingActionTurn } from "../../src/orchestrator/pending-action.mjs";
import {
  buildCommandConfirmationQuestion,
  commandNeedsImpactConfirmation,
  isExplicitHighImpactConfirmation,
  isCommandExecuteIntent,
  isDeploymentCommand,
} from "../../src/orchestrator/command-confirmation.mjs";

test("pasted dangerous commands retain a pending confirmation with explicit impact scope", () => {
  const question = buildCommandConfirmationQuestion("wrangler deploy", "tianxin1300/openmanus-v2", "main");
  assert.match(question, /生产环境/);
  assert.match(question, /tianxin1300\/openmanus-v2/);
  assert.match(question, /main/);
  const pending = buildPendingAction({
    actionType: "command_confirmation",
    knownParams: { repo: "tianxin1300/openmanus-v2", branch: "main", command: "wrangler deploy" },
    missingSlots: ["action"], question,
  });
  const decision = resolvePendingActionTurn({ pendingAction: pending, message: "执行", repo: "tianxin1300/openmanus-v2" });
  assert.equal(decision.decision, "clarify");
  assert.equal(decision.clearPendingAction, true);
  assert.equal(decision.pendingAction, null);
  assert.match(decision.question, /没有触发部署/);
  assert.equal(commandNeedsImpactConfirmation("wrangler deploy"), true);
  assert.equal(isExplicitHighImpactConfirmation("确认影响并执行"), true);
  assert.equal(isCommandExecuteIntent("确认影响并执行"), true);
  assert.equal(isExplicitHighImpactConfirmation("执行"), false);
  assert.equal(isDeploymentCommand("wrangler rollback --deployment-id abc"), true);
});

test("ambiguous command replies keep the confirmation open; explanation and cancellation are distinct", () => {
  const pending = buildPendingAction({
    actionType: "command_confirmation",
    knownParams: { repo: "tianxin1300/openmanus-v2", branch: "main", command: "git status" },
    missingSlots: ["action"], question: "解释还是执行？",
  });
  const unclear = resolvePendingActionTurn({ pendingAction: pending, message: "好吧", repo: "tianxin1300/openmanus-v2" });
  assert.equal(unclear.clearPendingAction, false);
  assert.equal(unclear.pendingAction.actionType, "command_confirmation");
  assert.equal(resolvePendingActionTurn({ pendingAction: pending, message: "解释", repo: "tianxin1300/openmanus-v2" }), null);
  const cancelled = resolvePendingActionTurn({ pendingAction: pending, message: "取消", repo: "tianxin1300/openmanus-v2" });
  assert.equal(cancelled.decision, "cancel");
  assert.match(cancelled.reply, /命令尚未执行/);
});
