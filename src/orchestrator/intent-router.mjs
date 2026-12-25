import { parseModelJson } from "../providers/keys.mjs";
import { looksLikeCancelIntent } from "./pending-action.mjs";

export const INTENT_TYPES = Object.freeze([
  "chat", "work", "clarify_slot", "running_question", "correction", "command_execution",
]);

const DEFAULT_EXAMPLES = {
  chat: ["你好", "谢谢", "解释一下 Durable Object 是什么", "随便聊聊", "今天有什么建议", "你能讲讲它的原理吗", "闲聊一下最近的技术趋势", "解释这个报错是什么意思"],
  work: ["修复这个文件里的错误", "更新 README 并补测试", "删除 docs/old.md", "在代码里新增接口", "帮我写一篇论文", "add a small test file", "在 docs 新增测试文档", "在 docs 新增测试文件", "在 docs/guide.md 新增一行说明", "创建分支并在 docs/smoke-acceptance.md 新增验收记录后开 PR", "帮我修这个模块并加上回归测试", "把配置文件更新一下", "新增一个 API 端点"],
  clarify_slot: ["在65", "这个怎么处理", "删掉", "删除这个", "PR 链接", "#65", "就那个文件", "帮我弄一下那个", "PR 号是哪个"],
  running_question: ["什么意思", "？", "为什么", "现在做到哪一步了", "你在等什么", "已经写了多少字", "能解释一下吗", "目前进展如何", "现在跑到哪儿了", "还要等什么结果", "现在进度到哪里了"],
  correction: ["把标题改成中文", "补充失败重试测试", "不要修改首页", "下一步先检查权限", "按这个要求继续", "章节增加风险分析", "再加一节风险评估", "后面章节把安全问题写进去", "下一章把安全问题写进去", "后续章节补上安全风险", "不要碰首页，接着完成", "后面的章节要加上安全分析"],
  command_execution: ["git status", "wrangler deploy", "npm test", "贴回滚命令", "rm -rf build", "解释这条 shell 命令", "请执行 wrangler rollback", "执行 npm run test", "把 git status 跑一下"],
};

export const INTENT_EXAMPLES = Object.freeze(Object.fromEntries(
  Object.entries(DEFAULT_EXAMPLES).map(([key, values]) => [key, Object.freeze([...values])]),
));

const TOKEN_RE = /[a-z0-9_./:-]+|[\u3400-\u9fff]/giu;
const COMMAND_RE = /^(?:\$\s*)?(?:git\s+(?:status|diff|log|show|rev-parse|ls-files|add|branch|grep|stash|commit|push|pull|checkout|switch|restore|reset|merge|rebase|fetch|clone|tag|remote|worktree)\b|gh|wrangler|npm|npx|pnpm|yarn|node|bun|curl|wget|bash|sh|rm|mv|cp|mkdir|cat|grep|find|sed|awk|docker|kubectl|terraform)\b/im;
const PR_RE = /(?:https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|(?:^|\s)#\d{1,7}\b|\bpull\s*request\s*#?\d+)/i;
const QUESTION_RE = /^(?:git\s*(?:是什么|是干什么的|代表什么)[？?。.!！…]*|[？?。.!！…]+|什么意思[？?。.!！…]*|为什么[？?。.!！…]*|怎么回事[？?。.!！…]*|现在到哪一步了[？?。.!！…]*|(?:你)?修改了哪些文件[？?。.!！…]*|下一步(?:是)?什么(?:时候|内容|安排)?[？?。.!！…]*|现在更新到哪(?:里)?了[？?。.!！…]*|什么是.{1,80}[？?。.!！…]*|什么叫.{1,80}[？?。.!！…]*|解释一下.{1,80}|说明一下.{1,80}|如何.{1,80}[？?。.!！…]*|怎么.{1,80}[？?。.!！…]*)$/u;
const CORRECTION_RE = /(?:补充|纠偏|改成|改为|不要|别再|增加|新增|添加|修改|更新|修复|重构|编写|撰写|删去|保留|下一步|按这个|按照|另外要求|更正|修正|把.{1,30}(?:改|换|加|补))/u;
const WORK_RE = /(?:修复|修改|更新|新增|添加|创建|实现|删除|移除|重构|编写|撰写|写一篇|补测试|改代码|改文件|部署|上线|fix|update|create|implement|delete|refactor|write|deploy)/iu;
const FILE_RE = /(?:^|[\s`"'(])(?:[\w.-]+\/)*[\w.-]+\.(?:mjs|js|ts|tsx|jsx|py|go|rs|md|mdx|json|yml|yaml|toml|css|html|sh)(?=$|[\s`"')。，,！!？?])/iu;

function tokens(text) {
  const raw = String(text || "").toLowerCase().match(TOKEN_RE) || [];
  const out = [...raw];
  const compact = String(text || "").toLowerCase().replace(/\s+/g, "");
  const chars = [...compact];
  for (let size = 2; size <= 3; size++) {
    for (let i = 0; i <= chars.length - size; i++) {
      const gram = chars.slice(i, i + size).join("");
      if (/[\u3400-\u9fff]/u.test(gram)) out.push(gram);
    }
  }
  return out;
}

function hashFeature(value, dimensions) {
  let hash = 0;
  for (let i = 0; i < value.length; i++) hash = (hash * 33 + value.charCodeAt(i)) % 65521;
  return hash % dimensions;
}

export function embedText(text, dimensions = 1024) {
  const vector = new Array(dimensions).fill(0);
  for (const token of tokens(text)) {
    const index = hashFeature(token, dimensions);
    vector[index] += (token.length % 2) ? 1 : -1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return norm ? vector.map((value) => value / norm) : vector;
}

export function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length || !left.length) return 0;
  let dot = 0, a = 0, b = 0;
  for (let i = 0; i < left.length; i++) {
    dot += Number(left[i]) * Number(right[i]);
    a += Number(left[i]) ** 2;
    b += Number(right[i]) ** 2;
  }
  return a && b ? dot / Math.sqrt(a * b) : 0;
}

function normalizeExamples(input) {
  const result = {};
  for (const intent of INTENT_TYPES) {
    const rows = Array.isArray(input?.[intent]) ? input[intent] : INTENT_EXAMPLES[intent];
    result[intent] = rows.filter((value) => typeof value === "string" && value.trim())
      .map((value) => value.trim().slice(0, 240)).slice(0, 80);
  }
  return result;
}

function routerConfig(env, examples, threshold, modelThreshold) {
  let configured = examples;
  if (!configured && typeof env?.INTENT_ROUTER_EXAMPLES_JSON === "string" && env.INTENT_ROUTER_EXAMPLES_JSON.length <= 24000) {
    try { configured = JSON.parse(env.INTENT_ROUTER_EXAMPLES_JSON); } catch { configured = null; }
  }
  const readThreshold = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 2 ? parsed : fallback;
  };
  return {
    examples: normalizeExamples(configured),
    threshold: readThreshold(threshold ?? env?.INTENT_ROUTER_THRESHOLD, 0.34),
    modelThreshold: readThreshold(modelThreshold ?? env?.INTENT_ROUTER_MODEL_THRESHOLD, 0.65),
  };
}

export function classifyDeterministicIntent(message, { running = false } = {}) {
  const text = String(message || "").trim();
  if (!text) return null;
  if (/^git\\s*(?:是什么|是干什么的|代表什么)[？?。.!！…]*$/u.test(text)) return { intent: running ? "running_question" : "chat", layer: 1, confidence: 1, missingSlots: [] };
  if (looksLikeCancelIntent(text) || /^(?:取消|停止|终止|中止|停下|停掉)[。！!？?]*$/u.test(text)) {
    return { intent: "cancel", layer: 1, confidence: 1, missingSlots: [] };
  }
  if (COMMAND_RE.test(text) || /\`{3}(?:bash|sh|shell|zsh|powershell)?[\s\S]*?\`{3}/i.test(text)) {
    return { intent: "command_execution", layer: 1, confidence: 1, missingSlots: ["action"], requiresConfirmation: true };
  }
  if (PR_RE.test(text) && !/(?:检查|查看|修复|更新|关闭|合并|评论|解释|分析|打开|处理)/u.test(text)) {
    return { intent: "clarify_slot", layer: 1, confidence: 1, missingSlots: ["action"] };
  }
  if (QUESTION_RE.test(text)) {
    return { intent: running ? "running_question" : "chat", layer: 1, confidence: 1, missingSlots: [] };
  }
  if (running && CORRECTION_RE.test(text)) {
    return { intent: "correction", layer: 1, confidence: 0.98, missingSlots: [] };
  }
  if (running && WORK_RE.test(text) && FILE_RE.test(text)) {
    return { intent: running ? "correction" : "work", layer: 1, confidence: 0.96, missingSlots: [] };
  }
  return null;
}

export function semanticMatch(message, examples, threshold) {
  const query = embedText(message);
  let best = null;
  for (const [intent, rows] of Object.entries(examples)) {
    for (const example of rows) {
      const score = cosineSimilarity(query, embedText(example));
      if (!best || score > best.confidence) best = { intent, confidence: score, example };
    }
  }
  return best && best.confidence >= threshold ? { ...best, layer: 2 } : null;
}

export async function routeIntent({
  message, provider, running = false, context = "", env = null,
  examples = null, threshold = null, modelThreshold = null,
} = {}) {
  const startedAt = Date.now();
  const deterministic = classifyDeterministicIntent(message, { running });
  if (deterministic) return { ...deterministic, latencyMs: Date.now() - startedAt };
  const config = routerConfig(env, examples, threshold, modelThreshold);
  const allowed = running
    ? { running_question: config.examples.running_question, correction: config.examples.correction, command_execution: config.examples.command_execution, clarify_slot: config.examples.clarify_slot, chat: config.examples.chat }
    : { chat: config.examples.chat, work: config.examples.work, clarify_slot: config.examples.clarify_slot, command_execution: config.examples.command_execution };
  const semantic = semanticMatch(message, allowed, config.threshold);
  if (semantic) return {
    intent: semantic.intent, layer: 2, confidence: semantic.confidence,
    matchedExample: semantic.example,
    missingSlots: semantic.intent === "clarify_slot" ? ["action"] : [],
    latencyMs: Date.now() - startedAt,
  };
  if (!provider) return { intent: "clarify_slot", layer: 3, confidence: 0, missingSlots: ["intent"], latencyMs: Date.now() - startedAt };
  const schema = "Return JSON only: {intent:'chat'|'work'|'clarify_slot'|'running_question'|'correction'|'command_execution',confidence:0..1,missingSlots:string[]}. Do not execute commands. In a running task, questions and small talk are running_question, only explicit new requirements are correction, and pasted shell/git/wrangler commands are command_execution requiring confirmation. Outside a running task, repository changes are work; questions are chat; unclear targets are clarify_slot.";
  let raw;
  try {
    raw = await provider.complete([
      { role: "system", content: schema + (context ? "\n\nCurrent context:\n" + context : "") },
      { role: "user", content: String(message || "") },
    ], { jsonMode: true, timeoutMs: 15000 });
  } catch {
    return { intent: "clarify_slot", layer: 3, confidence: 0, missingSlots: ["intent"], latencyMs: Date.now() - startedAt, needsClarification: true, fallbackReason: "classifier_unavailable" };
  }
  let parsed;
  try { parsed = parseModelJson(raw); } catch { parsed = null; }
  const intent = INTENT_TYPES.includes(parsed?.intent) ? parsed.intent : "clarify_slot";
  const confidence = Math.max(0, Math.min(1, Number(parsed?.confidence) || 0));
  const missingSlots = Array.isArray(parsed?.missingSlots) ? parsed.missingSlots.map(String).slice(0, 8) : [];
  return {
    intent: confidence < config.modelThreshold ? "clarify_slot" : intent,
    layer: 3,
    confidence,
    missingSlots: confidence < config.modelThreshold && !missingSlots.length ? ["intent"] : missingSlots,
    latencyMs: Date.now() - startedAt,
    ...(confidence < config.modelThreshold ? { needsClarification: true } : {}),
  };
}

export function routeIntentToChatKind(result) {
  if (result?.intent === "work" || result?.intent === "correction") return "work";
  if (result?.intent === "clarify_slot" || result?.intent === "command_execution") return "clarify";
  return "chat";
}
