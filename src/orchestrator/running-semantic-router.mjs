import { embedText, cosineSimilarity } from "./intent-router.mjs";
import { parseModelJson } from "../providers/keys.mjs";
import { extractExplicitPathsFromText } from "./pending-action.mjs";

export const RUNNING_ROUTES = Object.freeze([
  "question",
  "correction",
  "cancel",
  "approval",
  "new_task",
  "chitchat",
]);

export const RUNNING_ROUTE_LABELS = Object.freeze({
  question: "提问",
  correction: "纠偏",
  cancel: "取消",
  approval: "批准或拒绝",
  new_task: "新任务",
  chitchat: "闲聊",
});

export const RUNNING_ROUTE_EXAMPLES = Object.freeze({
  question: Object.freeze([
    "现在做到哪一步了",
    "目前进度怎么样",
    "进度如何",
    "还要等多久",
    "还要等什么结果",
    "当前在跑什么步骤",
    "修改了哪些文件",
    "写了多少字",
    "现在是什么状态",
    "卡在哪里了吗",
    "为什么这么慢",
    "什么意思",
    "怎么回事",
    "能解释一下吗",
    "下一步是什么",
    "当前分支叫什么",
    "有没有报错",
    "？",
    "what is the progress",
    "which step are we on",
    "status update please",
  ]),
  correction: Object.freeze([
    "把标题改成中文",
    "换个方向先做安全校验",
    "改方向，先修后端接口",
    "改一下方向，先别动这里，优先修移动端布局",
    "方向调整一下，不要动首页",
    "补充失败重试测试",
    "在下一步验证超时分支",
    "不要修改首页",
    "别碰这个文件，换另一个",
    "下一章补充风险分析",
    "后面章节把安全问题写进去",
    "按这个要求继续",
    "改成用 TypeScript 实现",
    "删除 docs/old.md",
    "把这个函数改成异步的",
    "再加一节性能评估",
    "顺手把错误处理也补上",
    "change direction and focus on tests",
    "add retry tests to the current task",
  ]),
  cancel: Object.freeze([
    "取消",
    "取消任务",
    "取消当前任务",
    "停下",
    "停掉",
    "停止执行",
    "终止任务",
    "中止",
    "算了不要了",
    "不做了",
    "别做了",
    "放弃这个任务",
    "删掉",
    "删掉这个任务",
    "删掉当前任务",
    "撤回并停止",
    "cancel this task",
    "stop and abort",
  ]),
  approval: Object.freeze([
    "批准",
    "同意",
    "确认",
    "执行",
    "运行",
    "跑一下",
    "确认执行",
    "确认影响并执行",
    "我确认影响并执行",
    "二次确认执行",
    "通过",
    "拒绝",
    "不同意",
    "驳回",
    "不批准",
    "先不执行",
    "不要执行",
    "approve",
    "confirm",
    "reject",
    "deny",
  ]),
  new_task: Object.freeze([
    "另外帮我修一下 README",
    "顺便另开一个新任务处理别的问题",
    "另一个不相关的需求，单独开任务",
    "新开一个任务做登录页",
    "顺便另开一件无关的事",
    "这是另一个独立需求，帮我新建文档",
    "别管当前这个，另起一个任务查性能",
    "再开一个新任务处理部署脚本",
    "新任务：更新项目说明文档",
    "无关的新需求，帮我加个图标组件",
    "另起一个任务写周报",
    "帮我单独开任务修复 CI 配置",
    "start a separate new task",
    "unrelated request: create a new doc",
  ]),
  chitchat: Object.freeze([
    "你好",
    "嗨",
    "在吗",
    "谢谢",
    "辛苦了",
    "太棒了",
    "好的收到",
    "哈哈",
    "早上好",
    "晚安",
    "今天天气不错",
    "你真聪明",
    "没事了，我就看看",
    "hello",
    "thanks",
    "good job",
  ]),
});

const APPROVE_DECISION_RE = /^(?:批准|同意|确认|执行|运行|跑一下|确认执行|确认影响并执行|我确认影响并执行|二次确认执行|通过|好的执行|就执行|确定执行|好|approve|confirm|yes|ok)[！!。.\s]*$/i;
const REJECT_DECISION_RE = /^(?:拒绝|不同意|驳回|不批准|先不执行|不要执行|不同意执行|reject|deny|no)[！!。.\s]*$/i;
const NEW_TASK_CUE_RE = /(?:^|[\s，,])(?:另外|新开|另开|另起|单独开|再开一个|独立需求|无关的新|新任务[:：]|start a (?:new|separate) task|unrelated)/i;
const CANCEL_EXACT_RE = /^(?:取消|取消任务|取消当前任务|停下|停掉|停止|停止执行|终止|终止任务|中止|算了|算了不要了|不要了|不用了|不做了|别做了|放弃|放弃这个任务|删掉|删掉吧|删掉这个|删掉这个任务|删掉当前任务|cancel|abort|stop)[！!。.\s]*$/i;
const PROGRESS_CUE_RE = /(?:^|[\s，,])(?:进度|到哪一步|做到哪|跑到哪|进展|还要等|什么状态|改了哪些文件|卡住|报错|多少字|？|\?)/i;
const CORRECTION_CUE_RE = /(?:改方向|换个方向|方向调整|补充|纠偏|改成|改为|不要碰|不要改|别改|别碰|下一章|后面章节|下一步先|再加一节)/i;
const CHITCHAT_CUE_RE = /^(?:你好|嗨|在吗|谢谢|多谢|辛苦了|太棒了|哈哈|早上好|晚上好|晚安|hello|hi|thanks|thank you)[！!。.\s]*$/i;

function normalizeExamples(customExamples) {
  const out = {};
  for (const route of RUNNING_ROUTES) {
    const list = Array.isArray(customExamples?.[route]) && customExamples[route].length
      ? customExamples[route]
      : RUNNING_ROUTE_EXAMPLES[route];
    out[route] = list.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim());
  }
  return out;
}

export function inferApprovalDecision(message) {
  const text = String(message || "").trim();
  if (REJECT_DECISION_RE.test(text)) return "reject";
  if (APPROVE_DECISION_RE.test(text)) return "approve";
  if (/(?:拒绝|不同意|驳回|不批准|不要执行|先不执行)/u.test(text)) return "reject";
  if (/(?:批准|同意|确认执行|确认影响并执行)/u.test(text)) return "approve";
  return null;
}

function buildContextSummary(task = {}, progress = null) {
  const parts = [];
  if (task?.instruction) parts.push("任务：" + String(task.instruction).slice(0, 120));
  if (task?.status) parts.push("状态：" + task.status);
  if (progress?.currentStep) parts.push("步骤：" + progress.currentStep);
  if (task?.pendingAction?.actionType) parts.push("待确认：" + task.pendingAction.actionType);
  const files = (Array.isArray(task?.diff) ? task.diff : []).map((d) => d?.path).filter(Boolean).slice(0, 5);
  if (files.length) parts.push("已改文件：" + files.join("、"));
  return parts.join(" | ");
}

export function scoreRunningRoutes({ message, task = {}, examples = null } = {}) {
  const text = String(message || "").trim();
  const routeExamples = normalizeExamples(examples);
  const queryVec = embedText(text);
  const scores = {};
  const matchedExamples = {};

  for (const route of RUNNING_ROUTES) {
    let bestScore = 0;
    let bestEx = "";
    const exList = routeExamples[route];
    // Combine max similarity (nearest utterance) with top-3 mean for stable ranking.
    const simList = [];
    for (const ex of exList) {
      const sim = cosineSimilarity(queryVec, embedText(ex));
      simList.push(sim);
      if (sim > bestScore) { bestScore = sim; bestEx = ex; }
    }
    simList.sort((a, b) => b - a);
    const topMean = simList.slice(0, 3).reduce((sum, v) => sum + v, 0) / Math.max(1, Math.min(3, simList.length));
    scores[route] = Number((bestScore * 0.78 + topMean * 0.22).toFixed(4));
    matchedExamples[route] = bestEx;
  }

  // Context-aware semantic priors (current task state + pending approvals + file overlap).
  const hasPending = Boolean(task?.pendingAction && task.pendingAction.status === "pending");
  const explicitPaths = extractExplicitPathsFromText(text, (Array.isArray(task?.diff) ? task.diff : []).map((d) => d?.path).filter(Boolean));
  const decision = inferApprovalDecision(text);

  if (CANCEL_EXACT_RE.test(text)) {
    scores.cancel = Math.max(scores.cancel, 0.98);
  }
  if (CHITCHAT_CUE_RE.test(text)) {
    scores.chitchat = Math.max(scores.chitchat, 0.92);
  }
  if (decision && hasPending) {
    scores.approval = Math.max(scores.approval, 0.99);
  } else if (decision && !hasPending) {
    scores.approval = Math.max(scores.approval, 0.86);
  }
  if (PROGRESS_CUE_RE.test(text) && !NEW_TASK_CUE_RE.test(text) && !CORRECTION_CUE_RE.test(text)) {
    scores.question = Math.max(scores.question, 0.9);
  }
  if (NEW_TASK_CUE_RE.test(text)) {
    scores.new_task = Math.max(scores.new_task, 0.93);
  }
  if (CORRECTION_CUE_RE.test(text) && !NEW_TASK_CUE_RE.test(text)) {
    scores.correction = Math.max(scores.correction, 0.9);
  }
  if (explicitPaths.length && !NEW_TASK_CUE_RE.test(text)) {
    scores.correction = Math.max(scores.correction, 0.88);
  }
  // Short unexplained reference fragments (e.g. "在65") should stay low-confidence so the model clarifies.
  const ranked = RUNNING_ROUTES
    .map((route) => ({ route, score: scores[route], example: matchedExamples[route] }))
    .sort((a, b) => b.score - a.score);
  const top = ranked[0];
  const runnerUp = ranked[1] || { route: null, score: 0 };
  const margin = Number((top.score - runnerUp.score).toFixed(4));
  return { scores, ranked, top, runnerUp, margin, decision };
}

export async function routeRunningMessage({
  message,
  task = {},
  progress = null,
  provider = null,
  examples = null,
  threshold = 0.28,
  minMargin = 0.08,
} = {}) {
  const startedAt = Date.now();
  const text = String(message || "").trim();
  const taskContextSummary = buildContextSummary(task, progress);
  const scored = scoreRunningRoutes({ message: text, task, examples });
  const confident = scored.top.score >= threshold && (scored.margin >= minMargin || scored.top.score >= 0.82);

  if (confident) {
    return {
      route: scored.top.route,
      label: RUNNING_ROUTE_LABELS[scored.top.route],
      confidence: scored.top.score,
      margin: scored.margin,
      matchedExample: scored.top.example,
      scores: scored.scores,
      candidates: scored.ranked.slice(0, 3),
      decision: scored.top.route === "approval" ? scored.decision : null,
      needsClarification: false,
      layer: "semantic",
      taskContextSummary,
      latencyMs: Date.now() - startedAt,
    };
  }

  // Low semantic confidence: ask model to pick among the 6 fixed routes with task context.
  if (provider?.complete) {
    try {
      const prompt = [
        "你是运行中任务的 Semantic Router，只能在以下 6 条固定路由中选一条：",
        "- question（提问）：询问当前任务进度、状态、文件、错误或解释",
        "- correction（纠偏）：修改当前任务方向、补充要求、删改当前任务里的指定文件",
        "- cancel（取消）：取消、停止、终止或删掉当前任务",
        "- approval（批准或拒绝）：对当前待确认操作表示批准/执行或拒绝",
        "- new_task（新任务）：与当前任务无关的新需求，需要另开新任务",
        "- chitchat（闲聊）：打招呼、致谢或轻松闲聊",
        "只返回 JSON：{route:'question'|'correction'|'cancel'|'approval'|'new_task'|'chitchat',confidence:0..1,decision?:'approve'|'reject'|null}。",
        "置信不足（<0.65）时如实给低分，不要强行猜测。",
      ].join("\n");
      const raw = await provider.complete([
        { role: "system", content: prompt },
        { role: "user", content: JSON.stringify({ message: text, context: taskContextSummary, semanticTopCandidates: scored.ranked.slice(0, 3) }) },
      ], { jsonMode: true, timeoutMs: 15000 });
      const parsed = parseModelJson(raw);
      const picked = RUNNING_ROUTES.includes(parsed?.route) ? parsed.route : null;
      const modelConf = Math.max(0, Math.min(1, Number(parsed?.confidence) || 0));
      if (picked && modelConf >= 0.65) {
        return {
          route: picked,
          label: RUNNING_ROUTE_LABELS[picked],
          confidence: modelConf,
          margin: scored.margin,
          matchedExample: scored.top.example,
          scores: scored.scores,
          candidates: scored.ranked.slice(0, 3),
          decision: picked === "approval" ? (parsed?.decision || scored.decision || null) : null,
          needsClarification: false,
          layer: "model_tiebreak",
          taskContextSummary,
          latencyMs: Date.now() - startedAt,
        };
      }
    } catch { /* fall through to single-sentence clarification */ }
  }

  return {
    route: null,
    label: "需澄清",
    confidence: scored.top.score,
    margin: scored.margin,
    matchedExample: scored.top.example,
    scores: scored.scores,
    candidates: scored.ranked.slice(0, 3),
    decision: null,
    needsClarification: true,
    layer: "clarify",
    taskContextSummary,
    latencyMs: Date.now() - startedAt,
  };
}
