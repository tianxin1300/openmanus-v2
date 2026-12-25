import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyDeterministicIntent,
  cosineSimilarity,
  embedText,
  routeIntent,
  semanticMatch,
  INTENT_EXAMPLES,
} from "../../src/orchestrator/intent-router.mjs";

test("layer one routes punctuation questions, cancel words, shell commands and PR references deterministically", () => {
  assert.equal(classifyDeterministicIntent("？", { running: true }).intent, "running_question");
  assert.equal(classifyDeterministicIntent("什么意思？", { running: true }).intent, "running_question");
  assert.equal(classifyDeterministicIntent("取消", { running: true }).intent, "cancel");
  const command = classifyDeterministicIntent("wrangler rollback --name openmanus-v2", { running: true });
  assert.equal(command.intent, "command_execution");
  assert.equal(command.requiresConfirmation, true);
  assert.equal(classifyDeterministicIntent("https://github.com/acme/repo/pull/65").intent, "clarify_slot");
  assert.equal(classifyDeterministicIntent("删除 docs/old.md", { running: true }).intent, "correction");
  for (const phrase of ["你修改了哪些文件", "下一步是什么", "现在更新到哪了"]) assert.equal(classifyDeterministicIntent(phrase, { running: true }).intent, "running_question", phrase);
  assert.equal(classifyDeterministicIntent("git是什么", { running: true })?.intent, "running_question");
  assert.equal(classifyDeterministicIntent("git 是干什么的？", { running: false })?.intent, "chat");
  assert.equal(classifyDeterministicIntent("删掉", { running: true }), null);
});

test("local hashed text embeddings are normalized and cosine similarity has stable boundaries", () => {
  const a = embedText("什么意思");
  const same = embedText("什么意思");
  const other = embedText("wrangler deploy");
  assert.equal(a.length, 1024);
  assert.ok(Math.abs(cosineSimilarity(a, same) - 1) < 1e-9);
  assert.ok(cosineSimilarity(a, other) < 0.5);
  assert.equal(cosineSimilarity([], []), 0);
});

test("layer two semantic examples cover prior failure phrases without invoking the model", async () => {
  let called = false;
  const provider = { async complete() { called = true; throw new Error("must_not_call_model"); } };
  for (const phrase of ["什么意思", "在65", "贴回滚命令"]) {
    const result = await routeIntent({ message: phrase, provider, running: true });
    assert.equal(result.layer, phrase === "什么意思" ? 1 : 2);
    assert.ok(result.intent === "running_question" || result.intent === "clarify_slot" || result.intent === "command_execution");
    if (phrase === "贴回滚命令") assert.equal(result.intent, "command_execution");
  }
  assert.equal(called, false);
});

test("layer-two routing accuracy covers historical failure phrases and synonym rewrites", () => {
  const cases = [
    { phrase: "什么意思？", intent: "running_question" },
    { phrase: "这句话是什么意思", intent: "running_question" },
    { phrase: "你现在还在等什么", intent: "running_question" },
    { phrase: "现在进度到哪里了", intent: "running_question" },
    { phrase: "目前进度怎么样", intent: "running_question" },
    { phrase: "后续章节补充安全风险", intent: "correction" },
    { phrase: "下一章把安全问题写进去", intent: "correction" },
    { phrase: "后面的章节要加上安全分析", intent: "correction" },
    { phrase: "把配置文件更新一下", intent: "work" },
    { phrase: "帮我修这个模块并加上回归测试", intent: "work" },
    { phrase: "就那个文件", intent: "clarify_slot" },
    { phrase: "我说的是那个文件", intent: "clarify_slot" },
    { phrase: "你能讲讲它的原理吗", intent: "chat" },
    { phrase: "闲聊一下最近的技术趋势", intent: "chat" },
    { phrase: "执行 npm run test", intent: "command_execution" },
    { phrase: "把 git status 跑一下", intent: "command_execution" },
  ];
  const results = cases.map((item) => semanticMatch(item.phrase, INTENT_EXAMPLES, 0.34));
  const categoryTotals = new Map();
  const categoryPassed = new Map();
  let passed = 0;
  cases.forEach((item, index) => {
    categoryTotals.set(item.intent, (categoryTotals.get(item.intent) || 0) + 1);
    const result = results[index];
    if (result?.layer === 2 && result.intent === item.intent && result.confidence >= 0.34) {
      passed += 1;
      categoryPassed.set(item.intent, (categoryPassed.get(item.intent) || 0) + 1);
    }
  });
  const accuracy = passed / cases.length;
  assert.ok(accuracy >= 0.9, `layer-two accuracy ${passed}/${cases.length} = ${accuracy}`);
  for (const [intent, total] of categoryTotals) {
    const categoryAccuracy = (categoryPassed.get(intent) || 0) / total;
    assert.equal(categoryAccuracy, 1, `layer-two ${intent} accuracy ${categoryPassed.get(intent) || 0}/${total}`);
  }
});

test("layer three uses structured confidence and asks instead of guessing below the threshold", async () => {
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      return JSON.stringify({ intent: "work", confidence: 0.4, missingSlots: ["targetPath"] });
    },
  };
  const result = await routeIntent({
    message: "把昨天那个东西照之前方式处理一下",
    provider,
    running: false,
    examples: { chat: [], work: [], clarify_slot: [], command_execution: [] },
    threshold: 0.99,
    modelThreshold: 0.65,
  });
  assert.equal(calls, 1);
  assert.equal(result.layer, 3);
  assert.equal(result.intent, "clarify_slot");
  assert.equal(result.confidence, 0.4);
  assert.deepEqual(result.missingSlots, ["targetPath"]);
  assert.equal(result.needsClarification, true);
});

test("layer three accepts a confident structured work classification", async () => {
  const provider = { async complete() { return JSON.stringify({ intent: "work", confidence: 0.91, missingSlots: [] }); } };
  const result = await routeIntent({
    message: "执行一项之前没见过的复杂改造请求",
    provider,
    running: false,
    examples: { chat: [], work: [], clarify_slot: [], command_execution: [] },
    threshold: 0.99,
  });
  assert.equal(result.intent, "work");
  assert.equal(result.confidence, 0.91);
});

test("layer-three provider failure returns a safe clarification instead of throwing", async () => {
  const result = await routeIntent({ message: "一条没有示例的新请求", provider: { async complete() { throw new Error("provider_unavailable"); } }, examples: { chat: [], work: [], clarify_slot: [], command_execution: [] }, threshold: 1 });
  assert.equal(result.intent, "clarify_slot");
  assert.equal(result.layer, 3);
  assert.equal(result.fallbackReason, "classifier_unavailable");
  assert.equal(result.needsClarification, true);
});

test("semantic threshold is inclusive at the boundary and local routing stays below 300ms", async () => {
  const examples = { chat: ["边界样例"], work: [], clarify_slot: [], command_execution: [] };
  const provider = { async complete() { throw new Error("model_fallback_not_expected"); } };
  const atBoundary = await routeIntent({ message: "边界样例", provider, examples, threshold: 1 });
  assert.equal(atBoundary.layer, 2);
  assert.equal(atBoundary.intent, "chat");
  assert.ok(atBoundary.latencyMs < 300);
  const belowBoundary = await routeIntent({
    message: "边界样例", provider, examples, threshold: 1.01,
    modelThreshold: 0.65,
  }).catch((error) => ({ error: error.message }));
  assert.equal(belowBoundary.intent, "clarify_slot");
  assert.equal(belowBoundary.layer, 3);
  assert.equal(belowBoundary.needsClarification, true);
});

test("Worker environment can add and remove per-intent semantic examples and tune thresholds", async () => {
  let called = false;
  const provider = { async complete() { called = true; return JSON.stringify({ intent: "chat", confidence: 0.9, missingSlots: [] }); } };
  const env = {
    INTENT_ROUTER_EXAMPLES_JSON: JSON.stringify({ chat: ["自定义问候"], work: [], clarify_slot: [], command_execution: [] }),
    INTENT_ROUTER_THRESHOLD: "0.9",
    INTENT_ROUTER_MODEL_THRESHOLD: "0.7",
  };
  const configured = await routeIntent({ message: "自定义问候", provider, env });
  assert.equal(configured.layer, 2);
  assert.equal(configured.intent, "chat");
  assert.equal(called, false);
  const removed = await routeIntent({ message: "你好", provider, env });
  assert.equal(removed.layer, 3);
  assert.equal(called, true);
});
