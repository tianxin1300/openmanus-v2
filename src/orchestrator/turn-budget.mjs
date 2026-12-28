// Turn budget (invariant 4/7, 09:08 retest): one task turn must reach
// an approval card or an explicit classified failure within the budget,
// with the current stage visible while it runs. No silent two-minute
// spin ending in a bare transport error.
export const TURN_BUDGET_MS = 55000;
export const TURN_STAGE_LABELS = {
  model_generating: "模型生成中",
  validating: "校验中",
  awaiting_approval: "等待批准",
};
export function turnBudget(env) {
  const raw = Number(env?.TURN_BUDGET_MS);
  return Number.isFinite(raw) && raw >= 5000 && raw <= 300000 ? raw : TURN_BUDGET_MS;
}
export function budgetExceededReply(elapsedMs, budgetMs) {
  return "这一轮等了 " + Math.round(elapsedMs / 1000) + " 秒还没生成审批卡，已按总时限（" + Math.round(budgetMs / 1000)
    + " 秒）停下，没有执行任何写操作，也没有建分支。原因是模型轮换/校验耗时过长（超时分类）。你这条消息已保留，点重试可再发一次；也可以把要求拆小一点再发。";
}
export async function emitTurnStage(emitThreadEvents, env, targetTask, stage, turnStartedMs, budgetMs) {
  await emitThreadEvents(env, targetTask, [{
    type: "turn.stage",
    data: { stage, label: TURN_STAGE_LABELS[stage] || stage, elapsedMs: Date.now() - turnStartedMs, budgetMs },
  }]).catch(() => {});
}

// source_sha alignment 2026-12-28 invariants-0908
