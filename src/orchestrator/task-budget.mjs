// Task-level chatTurn budget (segment 3, invariants 4/7): replaces the
// old single-round 55s hard budget. A task turn may run many model
// rounds across alarm steps and approval waits; only three task-level
// caps bound it — rounds, active duration, tool calls. Time parked in
// awaiting_approval never counts toward the duration cap, so a late
// approval cannot be killed by the wait itself. Exceeding any cap
// lands the turn failed with the exceeded item, completed steps, and
// the real retry entry (manual retry opens a fresh budget window).
export const TASK_BUDGET_DEFAULTS = { maxRounds: 12, maxDurationMs: 15 * 60 * 1000, maxToolCalls: 40 };
const CAPS = { maxRounds: 200, maxDurationMs: 24 * 60 * 60 * 1000, maxToolCalls: 2000 };
const ENV_KEYS = { maxRounds: "CHAT_TURN_MAX_ROUNDS", maxDurationMs: "CHAT_TURN_MAX_DURATION_MS", maxToolCalls: "CHAT_TURN_MAX_TOOL_CALLS" };

function validLimit(value, key) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= CAPS[key] ? n : null;
}

// Env wins over the budget stored on the chatTurn, stored wins over
// defaults; invalid values fall back instead of disabling the cap.
export function taskBudget(env = {}, stored = null) {
  const budget = {};
  for (const key of Object.keys(TASK_BUDGET_DEFAULTS)) {
    budget[key] = validLimit(env?.[ENV_KEYS[key]], key)
      ?? validLimit(stored?.[key], key)
      ?? TASK_BUDGET_DEFAULTS[key];
  }
  return budget;
}

const nonDedupCalls = (chatTurn) => (chatTurn?.executedCalls || []).filter((c) => !c?.deduplicated).length;

// Active milliseconds: accumulated folded segments plus the current
// segment. Awaiting/terminal turns have no open segment, so their
// wait is structurally excluded. Legacy turns without accounting
// fields count only from their last update (never from startedAt,
// which would charge an approval wait against the budget).
export function budgetUsage(chatTurn = {}, nowMs = Date.now()) {
  const segment = Number(chatTurn.budgetSegmentStartedAt);
  let activeMs = Math.max(0, Number(chatTurn.budgetActiveMs) || 0);
  if (Number.isFinite(segment) && segment > 0) {
    activeMs += Math.max(0, nowMs - segment);
  } else if (chatTurn.budgetActiveMs === undefined
    && ["queued", "planning", "model_turn", "tool_call", "executing", "verifying"].includes(chatTurn.state)) {
    const since = Date.parse(chatTurn.updatedAt || chatTurn.startedAt || "");
    if (Number.isFinite(since)) activeMs += Math.max(0, nowMs - since);
  }
  return {
    rounds: Math.max(0, (Number(chatTurn.round) || 0) - (Number(chatTurn.budgetBaseRound) || 0)),
    toolCalls: Math.max(0, nonDedupCalls(chatTurn) - (Number(chatTurn.budgetBaseToolCalls) || 0)),
    activeMs,
    completedSteps: (chatTurn.steps || []).length,
  };
}

// Returns null within budget, else every exceeded cap plus the usage
// snapshot the failure reply and finished event report.
export function budgetExceeded(chatTurn = {}, budget = TASK_BUDGET_DEFAULTS, nowMs = Date.now()) {
  const usage = budgetUsage(chatTurn, nowMs);
  const exceeded = [];
  if (usage.rounds >= budget.maxRounds) exceeded.push({ limit: "maxRounds", used: usage.rounds, max: budget.maxRounds });
  if (usage.activeMs > budget.maxDurationMs) exceeded.push({ limit: "maxDurationMs", used: usage.activeMs, max: budget.maxDurationMs });
  if (usage.toolCalls >= budget.maxToolCalls) exceeded.push({ limit: "maxToolCalls", used: usage.toolCalls, max: budget.maxToolCalls });
  return exceeded.length ? { exceeded, usage, budget } : null;
}

const LIMIT_LABELS = {
  maxRounds: (u, m) => "模型轮次已达上限（已用 " + u + " 轮，上限 " + m + " 轮）",
  maxDurationMs: (u, m) => "任务运行时长已达上限（已运行 " + Math.round(u / 1000) + " 秒，上限 " + Math.round(m / 1000) + " 秒；等待批准的时间不计入）",
  maxToolCalls: (u, m) => "工具调用次数已达上限（已调用 " + u + " 次，上限 " + m + " 次）",
};
export function budgetExceededReply(check) {
  const parts = (check?.exceeded || []).map((e) => LIMIT_LABELS[e.limit]?.(e.used, e.max) || e.limit);
  const steps = check?.usage?.completedSteps ?? 0;
  return "任务级预算超限，已停在失败步：" + parts.join("；")
    + "。已完成 " + steps + " 步，已完成的工具调用不会重跑，也没有继续执行新的写操作。"
    + "点「从失败步重试」可从失败步续跑（重试开启新的预算窗口）；也可以把要求拆小一点再发。";
}

// Fold the open segment into the accumulator (entering
// awaiting_approval or a terminal state) / open a fresh segment
// (leaving awaiting_approval, retry, first step).
export function foldBudgetSegment(chatTurn = {}, nowMs = Date.now()) {
  return { budgetActiveMs: budgetUsage(chatTurn, nowMs).activeMs, budgetSegmentStartedAt: null };
}
export function openBudgetSegment(chatTurn = {}, nowMs = Date.now()) {
  return {
    budgetActiveMs: Math.max(0, Number(chatTurn.budgetActiveMs) || 0),
    budgetSegmentStartedAt: Number(chatTurn.budgetSegmentStartedAt) > 0 ? Number(chatTurn.budgetSegmentStartedAt) : nowMs,
  };
}

export const TURN_STAGE_LABELS = {
  model_generating: "模型生成中",
  validating: "校验中",
  awaiting_approval: "等待批准",
};
// Stage events carry the task budget (not a per-round deadline) so
// the summary line can show which caps the turn runs under.
export async function emitTurnStage(emitThreadEvents, env, targetTask, stage, turnStartedMs, budget = TASK_BUDGET_DEFAULTS) {
  await emitThreadEvents(env, targetTask, [{
    type: "turn.stage",
    data: {
      stage, label: TURN_STAGE_LABELS[stage] || stage,
      elapsedMs: Math.max(0, Date.now() - turnStartedMs),
      budgetMs: budget.maxDurationMs, maxRounds: budget.maxRounds, maxToolCalls: budget.maxToolCalls,
    },
  }]).catch(() => {});
}
