import { parseModelJson } from "../providers/keys.mjs";
import { looksLikeCancelIntent } from "./pending-action.mjs";

export const INTENT_TYPES = Object.freeze([
  "chat", "work", "clarify_slot", "running_question", "correction", "command_execution",
]);

export const INTENT_EXAMPLES = Object.freeze({
  chat: ["你好", "谢谢", "解释一下 Durable Object 是什么", "你怎么看这个方案", "随便聊聊", "今天有什么建议"],
  work: ["修复这个文件里的错误", "更新 README 并补测试", "删除 docs/old.md", "在代码里新增接口", "帮我写一篇论文"],
  clarify_slot: ["看看这个", "在65", "这个怎么处理", "贴回滚命令", "PR 链接", "#65"],
  running_question: ["什么意思", "？", "为什么", "现在做到哪一步了", "你在等什么", "已经写了多少字", "能解释一下吗"],
  correction: ["把标题改成中文", "补充失败重试测试", "不要修改首页", "下一步先检查权限", "按这个要求继续", "章节增加风险分析"],
  command_execution: ["git status", "wrangler deploy", "npm test", "贴回滚命令", "rm -rf build", "解释这条 shell 命令"],
});

const TOKEN_RE = /[a-z0-9_./:-]+|[\u3400-\u9fff]/giu;
const COMMAND_RE = /^(?:\$\s*)?(?:git|gh|wrangler|npm|npx|pnpm|yarn|node|bun|curl|wget|bash|sh|rm|mv|cp|mkdir|cat|grep|find|sed|awk|docker|kubectl|terraform)\b/im;
const PR_RE = /(?:https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|(?:^|\s)#\d{1,7}\b|\bpull\s*request\s*#?\d+)/i;
const QUESTION_RE = /^(?:[？?。.!！…]+|什么意思[？?。.!！…]*|为什么[？?。.!！…]*|怎么回事[？?。.!！…]*)$/u;
const CORRECTION_RE = /(?:补充|纠偏|删掉|删除|移除|改成|改为|不要|别再|增加|删去|保留|下一步|按这个|按照|另外要求|更正|修正|把.{1,30}(?:改|换|加|删|补))/u;
const WORK_RE = /(?:修复|修改|更新|新增|添加|创建|实现|删除|移除|重构|编写|撰写|写一篇|补测试|改代码|改文件|部署|上线|fix|update|create|implement|delete|refactor|write|deploy)/iu;
const FILE_RE = /(?:^|[\s`"'(])(?:[\w.-]+\/)*[\w.-]+\.(?:mjs|js|ts|tsx|jsx|py|go|rs|md|mdx|json|yml|yaml|toml|css|html|sh)(?=$|[\s`"')。，,！!？?])/iu;

function tokens(text) {
  const raw = String(text || "").toLowerCase().match(TOKEN_RE) || [];
  const out = [];
  for (const token of raw) {
    if (/^[\u3400-\u9fff]$/u.test(token)) out.push(token);
    else out.push(token);
  }
  const compact = String(text || "").replace(/\s+/g, "");
  const chars = [...compact];
  for (let i = 0; i < chars.length - 1; i++) {
    if (/^[\u3400-\u9fff]$/u.test(chars[i]) && /^[\u3400-\u9fff]$/u.test(chars[i + 1])) out.push(chars[i] + chars[i + 1]);
  }
  return out;
}

function hashFeature(value) {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function embedText(text, dimensions = 256) {
  const vector = new Array(dimensions).fill(0);
  const list = tokens(text);
  for (const token of list) {
    const hash = hashFeature(token);
    const index = hash % dimensions;
    vector[index] += (hash & 1) ? 1 : -1;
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

export function classifyDeterministicIntent(message, { running = false } = {}) {
  const text = String(message || "").trim();
  if (!text) return null;
  if (looksLikeCancelIntent(text)) return { intent: "cancel", layer: 1, confidence: 1, missingSlots: [] };
  if (COMMAND_RE.test(text) || /\`{3}(?:bash|sh|shell|zsh|powershell)?[\s\S]*?\`{3}/i.test(text)) {
    return { intent: "command_execution", layer: 1, confidence: 1, missingSlots: ["action"], requiresConfirmation: true };
  }
  if (PR_RE.test(text) && !/(?:检查|查看|修复|更新|关闭|合并|评论|解释|分析|打开|处理)/u.test(text)) {
    return { intent: "clarify_slot", layer: 1, confidence: 1, missingSlots: ["action"] };
  }
  if (QUESTION_RE.test(text) || /^(?:什么意思|为什么|怎么回事)\s*[？?]?$/u.test(text)) {
    return { intent: running ? "running_question" : "chat", layer: 1, confidence: 1, missingSlots: [] };
  }
  if (running && CORRECTION_RE.test(text)) {
    return { intent: "correction", layer: 1, confidence: 0.98, missingSlots: [] };
  }
  if (WORK_RE.test(text) && (!running || FILE_RE.test(text) || CORRECTION_RE.test(text))) {
    return { intent: running ? "correction" : "work", layer: 1, confidence: 0.96, missingSlots: [] };
  }
  return null;
}

function semanticMatch(message, examples, threshold) {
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

export async function routeIntent({ message, provider, running = false, context = "", examples = INTENT_EXAMPLES, threshold = 0.34, modelThreshold = 0.65 } = {}) {
  const startedAt = Date.now();
  const deterministic = classifyDeterministicIntent(message, { running });
  if (deterministic) return { ...deterministic, latencyMs: Date.now() - startedAt };
  const allowed = running
    ? { running_question: examples.running_question, correction: examples.correction, command_execution: examples.command_execution, clarify_slot: examples.clarify_slot, chat: examples.chat }
    : { chat: examples.chat, work: examples.work, clarify_slot: examples.clarify_slot, command_execution: examples.command_execution };
  const semantic = semanticMatch(message, allowed, threshold);
  if (semantic) return { intent: semantic.intent, layer: 2, confidence: semantic.confidence, matchedExample: semantic.example, missingSlots: semantic.intent === "clarify_slot" ? ["action"] : [], latencyMs: Date.now() - startedAt };
  if (!provider) return { intent: "clarify_slot", layer: 3, confidence: 0, missingSlots: ["intent"], latencyMs: Date.now() - startedAt };
  const schema = "Return JSON only: {intent:'chat'|'work'|'clarify_slot'|'running_question'|'correction'|'command_execution',confidence:0..1,missingSlots:string[]}. Do not execute commands. In a running task, questions and small talk are running_question, only explicit new requirements are correction, and pasted shell/git/wrangler commands are command_execution requiring confirmation. Outside a running task, repository changes are work; questions are chat; unclear targets are clarify_slot.";
  const raw = await provider.complete([
    { role: "system", content: schema + (context ? "\n\nCurrent context:\n" + context : "") },
    { role: "user", content: String(message || "") },
  ], { jsonMode: true, timeoutMs: 15000 });
  const parsed = parseModelJson(raw);
  const intent = INTENT_TYPES.includes(parsed?.intent) ? parsed.intent : "clarify_slot";
  const confidence = Math.max(0, Math.min(1, Number(parsed?.confidence) || 0));
  const missingSlots = Array.isArray(parsed?.missingSlots) ? parsed.missingSlots.map(String).slice(0, 8) : [];
  return {
    intent: confidence < modelThreshold ? "clarify_slot" : intent,
    layer: 3,
    confidence,
    missingSlots: confidence < modelThreshold && !missingSlots.length ? ["intent"] : missingSlots,
    latencyMs: Date.now() - startedAt,
    ...(confidence < modelThreshold ? { needsClarification: true } : {}),
  };
}

export function routeIntentToChatKind(result) {
  if (result?.intent === "work" || result?.intent === "correction") return "work";
  if (result?.intent === "clarify_slot" || result?.intent === "command_execution") return "clarify";
  return "chat";
}
