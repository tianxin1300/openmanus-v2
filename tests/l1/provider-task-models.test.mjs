// Task model ranking is probe-decided: GLM 5.3 / Particle-1 429 in
// the 2026-12-27 probe, so groq gpt-oss leads task turns.
import test from "node:test";
import assert from "node:assert/strict";
import { buildProviderGroups, getProvider, isTaskLikeMessage, MODEL_CANDIDATES } from "../../src/providers/index.mjs";
import { clearProviderNegativeCache } from "../../src/providers/router.mjs";

const ENV = {
  PROVIDER: "groq",
  GROQ_KEYS: "g1",
  OPENROUTER_KEYS: "or1",
  GEMINI_KEYS: "gm1",
  ZHIPU_KEYS: "z1",
  NVIDIA_KEYS: "n1",
  VOLCANO_API_KEY: "v1",
  DEEPSEEK_KEYS: "d1",
  QWEN_KEYS: "q1",
  OPENAI_KEYS: "o1",
  HF_TOKEN: "h1",
  ANTHROPIC_KEYS: "a1",
};

test("pool keeps every existing model and adds particle-1", () => {
  assert.deepEqual(MODEL_CANDIDATES.openrouter, ["openai/gpt-4o-mini", "z-ai/glm-5.3:free", "particle-ai/particle-1:free"]);
  assert.deepEqual(MODEL_CANDIDATES.groq, ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
  assert.deepEqual(MODEL_CANDIDATES.gemini, ["gemini-3.8-flash", "gemini-3.5-flash-lite"]);
  assert.deepEqual(MODEL_CANDIDATES.zhipu, ["glm-4.7-flash", "glm-5.4", "glm-4.5"]);
  assert.equal(MODEL_CANDIDATES.nvidia.length, 3);
  assert.equal(MODEL_CANDIDATES.volcano.length, 2);
  assert.deepEqual(MODEL_CANDIDATES.deepseek, ["deepseek-chat"]);
  assert.deepEqual(MODEL_CANDIDATES.qwen, ["qwen-plus"]);
  assert.deepEqual(MODEL_CANDIDATES.openai, ["gpt-4.1-mini"]);
  assert.deepEqual(MODEL_CANDIDATES.huggingface, ["openai/gpt-oss-120b"]);
  assert.deepEqual(MODEL_CANDIDATES.anthropic, ["claude-3-5-haiku-latest"]);
});

test("ordinary order unchanged; task order follows probe passers, GLM/Particle demoted to tail", () => {
  const ordinary = buildProviderGroups(ENV, { providerOrder: ["groq", "openrouter"] }).groups;
  assert.equal(ordinary[0].provider, "groq");
  assert.deepEqual(ordinary.find((g) => g.provider === "openrouter").models,
    ["openai/gpt-4o-mini", "z-ai/glm-5.3:free", "particle-ai/particle-1:free"]);
  // Stored default providerOrder must not demote the task ranking.
  const task = buildProviderGroups(ENV, { taskMode: true, providerOrder: ["groq", "openrouter", "gemini"] }).groups;
  assert.equal(task[0].provider, "groq");
  assert.deepEqual(task[0].models, ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
  const taskOpenrouter = task.find((g) => g.provider === "openrouter");
  assert.deepEqual(taskOpenrouter.models, ["openai/gpt-4o-mini", "z-ai/glm-5.3:free", "particle-ai/particle-1:free"]);
});

test("task-like classification: greeting is ordinary, trigger is task", () => {
  assert.equal(isTaskLikeMessage("你好"), false);
  assert.equal(isTaskLikeMessage("今天天气怎么样"), false);
  assert.equal(isTaskLikeMessage("执行 workspace_exec 写批，在任务分支创建 docs/exec-loop-probe-20261227.md，内容一行 exec loop probe 2026-12-27，然后 git status"), true);
  assert.equal(isTaskLikeMessage("帮我修这个 bug 并跑测试"), true);
});

test("task attempts hit probe winner first, then next passer", async () => {
  clearProviderNegativeCache();
  const originalFetch = globalThis.fetch;
  const bodies = [];
  try {
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.model === "openai/gpt-oss-120b") return new Response("limited", { status: 429 });
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    };
    const provider = getProvider(ENV, { taskMode: true, sleep: async () => {} });
    const out = await provider.complete([{ role: "user", content: "修 bug" }]);
    assert.equal(out, "ok");
    assert.deepEqual(bodies.map((b) => b.model), ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
    assert.deepEqual(provider.lastUsed, { provider: "groq", model: "openai/gpt-oss-20b" });
  } finally {
    globalThis.fetch = originalFetch;
    clearProviderNegativeCache();
  }
});

test("ordinary GLM call uses low effort, never upstream max; reasoning delta is not body text", async () => {
  clearProviderNegativeCache();
  const originalFetch = globalThis.fetch;
  const bodies = [];
  const seen = [];
  try {
    globalThis.fetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      const sse = [
        'data: {"choices":[{"delta":{"reasoning":"thinking hard","content":"你"}}]}',
        'data: {"choices":[{"delta":{"reasoning_details":[{"text":"more"}],"content":"好"}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const provider = getProvider(
      { PROVIDER: "openrouter", OPENROUTER_KEYS: "or1" },
      { preferredProvider: "openrouter", preferredModel: "z-ai/glm-5.3:free", sleep: async () => {} },
    );
    const detail = await provider.completeDetailed(
      [{ role: "user", content: "你好" }],
      { onToken: async (t) => { seen.push(t); } },
    );
    assert.equal(detail.text, "你好");
    assert.deepEqual(seen, ["你", "好"]);
    assert.deepEqual(bodies[0].reasoning, { effort: "low", exclude: true });
  } finally {
    globalThis.fetch = originalFetch;
    clearProviderNegativeCache();
  }
});
