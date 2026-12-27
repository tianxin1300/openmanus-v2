import test from "node:test";
import assert from "node:assert/strict";
import { assessToolCalls, probeModels, PROBE_PATH, PROBE_CONTENT } from "../../src/providers/model-probe.mjs";
import { clearProviderNegativeCache } from "../../src/providers/router.mjs";

test("assessToolCalls: full batch with fileWrites passes, split echo fails", () => {
  const good = assessToolCalls([{
    name: "workspace_exec",
    arguments: {
      commands: ["mkdir -p docs", "git status"],
      fileWrites: [{ path: PROBE_PATH, content: PROBE_CONTENT }],
    },
  }]);
  assert.equal(good.fullBatch, true);
  assert.equal(good.fileWritesOk, true);
  const split = assessToolCalls([
    { name: "workspace_exec", arguments: { commands: ["mkdir -p docs"] } },
    { name: "workspace_exec", arguments: { commands: ['echo "exec loop probe 2026-12-27" > ' + PROBE_PATH] } },
    { name: "workspace_exec", arguments: { commands: ["git status"] } },
  ]);
  assert.equal(split.fullBatch, false);
  assert.equal(split.split, true);
  assert.equal(split.echoRedirect, true);
  assert.equal(split.fileWritesOk, false);
});

test("probeModels covers the whole pool, classifies errors, never leaks keys", async () => {
  clearProviderNegativeCache();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.includes("openrouter.ai/api/v1/models")) {
        return Response.json({
          data: [
            { id: "z-ai/glm-5.3:free", supported_parameters: ["tools", "tool_choice"], context_length: 1048576 },
            { id: "particle-ai/particle-1:free", supported_parameters: ["tools", "tool_choice"], context_length: 1048576 },
            { id: "openai/gpt-4o-mini", supported_parameters: ["tools", "tool_choice"] },
          ],
        });
      }
      const body = JSON.parse(init.body);
      if (body.model === "particle-ai/particle-1:free") {
        const sse = [
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"workspace_exec","arguments":"{\\"commands\\":[\\"mkdir -p docs\\",\\"git status\\"],\\"fileWrites\\":[{\\"path\\":\\"' + PROBE_PATH + '\\",\\"content\\":\\"' + PROBE_CONTENT + '\\"}]}"}}]}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
          "data: [DONE]",
          "",
        ].join("\n\n");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response("limited", { status: 429 });
    };
    const report = await probeModels(
      { PROVIDER: "groq", GROQ_KEYS: "groq-secret-canary", OPENROUTER_KEYS: "or-secret-canary" },
      { timeoutMs: 5000 },
    );
    // Whole pool: 11 providers, 20 models, unconfigured ones included.
    assert.equal(report.total, 20);
    assert.equal(report.results.filter((r) => !r.configured).length, 15);
    const particle = report.results.find((r) => r.model === "particle-ai/particle-1:free");
    assert.equal(particle.healthy, true);
    assert.equal(particle.taskEligible, true);
    assert.ok(particle.firstTokenMs !== null);
    const glm = report.results.find((r) => r.model === "z-ai/glm-5.3:free");
    assert.equal(glm.checks.metadata, true);
    assert.equal(glm.healthy, false);
    assert.equal(glm.error.kind, "rate_limited");
    assert.equal(glm.error.status, 429);
    assert.equal(JSON.stringify(report).includes("secret-canary"), false);
  } finally {
    globalThis.fetch = originalFetch;
    clearProviderNegativeCache();
  }
});
