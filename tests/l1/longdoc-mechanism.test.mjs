import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { getProvider, LONGDOC_FAILOVER_ORDER } from "../../src/providers/index.mjs";
import { OpenAICompatibleProvider } from "../../src/providers/openai-compatible.mjs";
import { GeminiProvider } from "../../src/providers/gemini.mjs";
import { AnthropicProvider } from "../../src/providers/anthropic.mjs";
import {
  LONGDOC_AUTO_CONT_MAX,
  LONGDOC_MAX_TOKENS,
  generateChapterWithContinuation,
  getLongDocCorrections,
  isLongDocRequest,
  overlapCut,
  validateProseAcceptance,
} from "../../src/orchestrator/longdoc.mjs";

const REPO = "tianxin1300/openmanus-v2";
const BASE_SHA = "a".repeat(40);

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function makeAccessFixture() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const issuer = "https://juheti-open-pages.cloudflareaccess.com";
  const aud = "aud-longdoc";
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "kid-ld" }));
  const payload = b64url(JSON.stringify({ iss: issuer, aud: [aud], sub: "user-ld", email: "ld@example.com", exp: now + 300 }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(header + "." + payload));
  return { issuer, aud, pubJwk, jwt: header + "." + payload + "." + b64url(sig) };
}

function makeMemoryTasksBinding(envRef) {
  const instances = new Map();
  return {
    idFromName(key) { return key; },
    get(id) {
      if (!instances.has(id)) {
        const store = new Map();
        const state = {
          storage: {
            async get(k) { return store.has(k) ? structuredClone(store.get(k)) : undefined; },
            async put(k, v) { store.set(k, structuredClone(v)); },
            async setAlarm() {},
            async deleteAlarm() {},
          },
        };
        instances.set(id, { state, doObj: null });
      }
      const entry = instances.get(id);
      return {
        fetch(url, init) {
          if (!entry.doObj) entry.doObj = new TaskRecord(entry.state, envRef.env);
          return entry.doObj.fetch(new Request(url, init));
        },
        async runAlarm() {
          if (!entry.doObj) entry.doObj = new TaskRecord(entry.state, envRef.env);
          return entry.doObj.alarm();
        },
      };
    },
  };
}

function makeGithubFake() {
  const files = new Map([["README.md", "# openmanus-v2\n"]]);
  let seq = 1;
  let headSha = BASE_SHA;
  let branchCreated = null;
  const prs = [];
  const nextSha = () => String(++seq).padStart(40, "0");
  const mcp = {
    async fetch(req) {
      const rpc = await req.json();
      const { name, arguments: args } = rpc.params;
      let result;
      if (name === "get_branch") {
        if (args.branch === "main") result = { name: "main", commit: { sha: BASE_SHA } };
        else if (!branchCreated || args.branch !== branchCreated) result = { name: args.branch, commit: { sha: null } };
        else result = { name: branchCreated, commit: { sha: headSha } };
      } else if (name === "create_branch") {
        branchCreated = args.branch;
        headSha = BASE_SHA;
        result = { ref: "refs/heads/" + args.branch, head_sha: BASE_SHA };
      } else if (name === "get_commit") {
        result = { sha: args.ref, tree: { sha: "c".repeat(40) } };
      } else if (name === "get_tree") {
        result = { truncated: false, tree: [...files.entries()].map(([p, c]) => ({ type: "blob", path: p, size: c.length, sha: "e".repeat(40) })) };
      } else if (name === "get_file") {
        result = files.get(args.path) ?? "";
      } else if (name === "create_file") {
        files.set(args.path, args.content);
        headSha = nextSha();
        result = { head_sha: headSha };
      } else if (name === "patch_file") {
        const cur = files.get(args.path) || "";
        files.set(args.path, cur.replace(args.search, () => args.replace));
        headSha = nextSha();
        result = { head_sha: headSha };
      } else if (name === "list_runs") {
        result = { workflow_runs: [{ id: 51400000001, head_sha: headSha, status: "completed", conclusion: "success", html_url: "https://github.com/" + REPO + "/actions/runs/51400000001" }] };
      } else if (name === "list_run_jobs") {
        result = { jobs: [{ id: 1, name: "l1-guardrails", status: "completed", conclusion: "success" }] };
      } else if (name === "list_prs") {
        const headBranch = String(args.head || "").split(":").pop();
        result = prs.filter((p) => p.head?.ref === headBranch);
      } else if (name === "create_pr") {
        const pr = { number: 99, html_url: "https://github.com/" + REPO + "/pull/99", state: "open", head: { ref: args.head, sha: headSha }, base: { ref: "main", sha: BASE_SHA } };
        prs.push(pr);
        result = pr;
      } else {
        throw new Error("unexpected_tool:" + name);
      }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] } });
    },
  };
  return { mcp, files, prs };
}

function makeRichParagraphs(prefix, count, targetChars = 2200) {
  let out = "";
  let i = 1;
  while (out.length < targetChars) {
    out += `${prefix}第${i}段详细论述分布式系统与工程实践中的状态复制机制、网络分区容错以及持久化恢复策略，确保论证完整、数据详实并给出实际运行边界条件与故障演练分析。\n\n`;
    i++;
  }
  return out;
}

test("longdoc reads task corrections and injects them into the next chapter model input", async () => {
  const correction = "下一章必须增加 GitHub App Installation 失败根因和生产日志证据";
  const task = {
    turnMessageStartIndex: 0,
    messages: [
      { role: "user", content: "写一篇长文" },
      { role: "user", content: correction, metaType: "task_correction" },
    ],
  };
  const corrections = getLongDocCorrections(task);
  assert.equal(corrections, correction);
  let seen = "";
  const provider = {
    provider: "openrouter",
    model: "test-model",
    async completeDetailed(messages) {
      seen = messages.map((message) => message.content || "").join("\\n");
      return { text: "## 下一章\\n\\n" + makeRichParagraphs("后续章节：", 1, 2200) + "\\n<!-- CHAPTER_COMPLETE -->", finish_reason: "stop", usage: {}, provider: "openrouter", model: "test-model" };
    },
  };
  const result = await generateChapterWithContinuation({
    provider, instruction: "写一篇长文", chapterTitle: "下一章", chapterIndex: 1, totalChapters: 3,
    corrections, targetChars: 2200, minChars: 2000,
  });
  assert.equal(result.gatePassed, true);
  assert.ok(seen.includes(correction), "correction must be present in the actual model input");
});

test("providers return unified { text, finish_reason, usage }, respect maxTokens/jsonMode/timeoutMs, and preserve string complete()", async () => {
  const origFetch = globalThis.fetch;
  const bodies = [];
  try {
    globalThis.fetch = async (url, init) => {
      bodies.push({ url: String(url), body: JSON.parse(init.body) });
      if (String(url).includes("generativelanguage")) {
        return Response.json({
          candidates: [{ content: { parts: [{ text: "Gemini长文" }] }, finishReason: "MAX_TOKENS" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4096, totalTokenCount: 4106 },
        });
      }
      if (String(url).includes("anthropic.com")) {
        return Response.json({
          content: [{ type: "text", text: "Claude长文" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 15, output_tokens: 512 },
        });
      }
      return Response.json({
        choices: [{ message: { content: "OpenAI长文" }, finish_reason: "length" }],
        usage: { prompt_tokens: 20, completion_tokens: 4096, total_tokens: 4116 },
      });
    };

    const oai = new OpenAICompatibleProvider("openrouter", "k1", "z-ai/glm-5.3:free");
    const oaiDetail = await oai.completeDetailed([{ role: "user", content: "hi" }], { maxTokens: LONGDOC_MAX_TOKENS, jsonMode: false });
    assert.equal(oaiDetail.text, "OpenAI长文");
    assert.equal(oaiDetail.finish_reason, "length");
    assert.deepEqual(oaiDetail.usage, { inputTokens: 20, outputTokens: 4096, totalTokens: 4116 });
    assert.equal(bodies[0].body.max_tokens, 4096);
    assert.equal(bodies[0].body.response_format, undefined);
    assert.equal(typeof (await oai.complete([{ role: "user", content: "hi" }])), "string");

    const gem = new GeminiProvider("g-key");
    const gemDetail = await gem.completeDetailed([{ role: "user", content: "hi" }], { maxTokens: 4096, jsonMode: false });
    assert.equal(gemDetail.finish_reason, "length");
    assert.equal(gemDetail.usage.outputTokens, 4096);
    assert.equal(bodies[2].body.generationConfig.maxOutputTokens, 4096);
    assert.equal(bodies[2].body.generationConfig.responseMimeType, undefined);

    const ant = new AnthropicProvider("a-key");
    const antDetail = await ant.completeDetailed([{ role: "user", content: "hi" }], { maxTokens: 4096 });
    assert.equal(antDetail.finish_reason, "stop");
    assert.equal(antDetail.usage.totalTokens, 527);

    // Timeout rotates via ResilientProvider
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("openrouter.ai")) {
        return await new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      return Response.json({ choices: [{ message: { content: "Groq接替输出" }, finish_reason: "stop" }], usage: { total_tokens: 99 } });
    };
    const router = getProvider({ OPENROUTER_KEYS: "or-1", GROQ_KEYS: "g-1" }, { longDoc: true });
    const rotated = await router.completeDetailed([{ role: "user", content: "hi" }], { maxTokens: 4096, jsonMode: false, timeoutMs: 25 });
    assert.equal(rotated.text, "Groq接替输出");
    assert.equal(rotated.provider, "groq");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("finish_reason=length auto-continues up to 4 rounds with cross-model longdoc order and overlapCut dedup", async () => {
  const origFetch = globalThis.fetch;
  const callOrder = [];
  const p1 = "## 第一章：演进脉络\n\n" + makeRichParagraphs("架构基础：", 1, 1100) + "这段结尾文字将在下一轮被重复衔接。";
  const p2 = "这段结尾文字将在下一轮被重复衔接。\n\n" + makeRichParagraphs("工程实践：", 1, 1200) + "\n<!-- CHAPTER_COMPLETE -->";
  try {
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.max_tokens, 4096);
      assert.equal(body.response_format, undefined);
      if (String(url).includes("openrouter.ai")) {
        callOrder.push("openrouter");
        return Response.json({ choices: [{ message: { content: p1 }, finish_reason: "length" }], usage: { completion_tokens: 4096 } });
      }
      if (String(url).includes("api.groq.com")) {
        callOrder.push("groq");
        return Response.json({ choices: [{ message: { content: p2 }, finish_reason: "stop" }], usage: { completion_tokens: 1800 } });
      }
      throw new Error("unexpected_url:" + url);
    };
    const res = await generateChapterWithContinuation({
      env: { PROVIDER: "groq", GROQ_KEYS: "g1", OPENROUTER_KEYS: "or1" },
      instruction: "写一篇长篇架构论文",
      chapterTitle: "第一章：演进脉络",
      chapterIndex: 0,
      totalChapters: 2,
    });
    assert.equal(LONGDOC_FAILOVER_ORDER[0], "openrouter");
    assert.equal(LONGDOC_FAILOVER_ORDER[1], "groq");
    assert.deepEqual(callOrder, ["openrouter", "groq"]);
    assert.equal(res.continuations, 1);
    assert.equal(res.finishReason, "stop");
    assert.equal(res.text.includes("CHAPTER_COMPLETE"), false);
    assert.equal(res.text.split("这段结尾文字将在下一轮被重复衔接。").length - 1, 1);
    assert.ok(res.actualChars >= 2000);
    assert.equal(overlapCut("结尾重复的二十个字用于去重检查", "重复的二十个字用于去重检查后面新内容"), 13);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("acceptance gate rejects placeholders, empty sections, 77-line templates, and <90% length, triggering rewrite", async () => {
  const gatePlaceholder = validateProseAcceptance("## 第一章\n\n这里是完整段落。\n\n【待补充】\n" + makeRichParagraphs("补充", 1, 2100), { minChars: 2000 });
  assert.equal(gatePlaceholder.ok, false);
  assert.match(gatePlaceholder.reason, /^placeholder_detected:/);

  const gateEmpty = validateProseAcceptance("## 第一章\n\n## 第二章\n\n" + makeRichParagraphs("正文", 1, 2200), { minChars: 2000 });
  assert.equal(gateEmpty.ok, false);
  assert.equal(gateEmpty.reason, "empty_section:第一章");

  const template77 = Array.from({ length: 77 }, (_, i) => (i % 7 === 0 ? `## 第${i / 7 + 1}部分` : `- 要点 ${i}：概述设计方案`)).join("\n");
  const gate77 = validateProseAcceptance(template77, { minChars: 2000 });
  assert.equal(gate77.ok, false);
  assert.equal(gate77.reason, "outline_density_rejected");

  const gate90 = validateProseAcceptance("## 全文\n\n" + makeRichParagraphs("短稿", 1, 2200), { minChars: 2700 });
  assert.equal(gate90.ok, false);
  assert.match(gate90.reason, /^insufficient_length:/);

  // Integration: 1st round returns 77-line template with TODO -> rejected -> 2nd round delivers clean full chapter
  let round = 0;
  let rejectedCount = 0;
  const mockProvider = {
    provider: "openrouter",
    model: "z-ai/glm-5.3:free",
    async completeDetailed() {
      round += 1;
      if (round === 1) {
        return { text: template77 + "\nTODO: 待补充", finish_reason: "stop", usage: {}, provider: "openrouter", model: "z-ai/glm-5.3:free" };
      }
      return { text: "## 第一章：深入分析\n\n" + makeRichParagraphs("高质量正文：", 1, 2300) + "\n<!-- CHAPTER_COMPLETE -->", finish_reason: "stop", usage: {}, provider: "groq", model: "openai/gpt-oss-120b" };
    },
  };
  const ch = await generateChapterWithContinuation({
    provider: mockProvider,
    instruction: "写一篇深入报告",
    chapterTitle: "第一章：深入分析",
    onGateRejected: () => { rejectedCount += 1; },
  });
  assert.equal(rejectedCount, 1);
  assert.equal(ch.continuations, 1);
  assert.ok(ch.actualChars >= 2000);

  // Exhausting all 4 continuations with placeholder must fail closed AND preserve partial
  let partialSaved = "";
  const badProvider = {
    provider: "openrouter",
    model: "m1",
    async completeDetailed() {
      return { text: "## 第一章\n\n正文内容但含【略】占位符。\n" + makeRichParagraphs("草稿", 1, 1500), finish_reason: "stop", usage: {}, provider: "openrouter", model: "m1" };
    },
  };
  await assert.rejects(
    () => generateChapterWithContinuation({
      provider: badProvider,
      instruction: "写报告",
      chapterTitle: "第一章",
      onPartial: (p) => { partialSaved = p.partialText; },
    }),
    /longdoc_acceptance_failed:placeholder_detected/
  );
  assert.ok(partialSaved.includes("正文内容"));
  assert.equal(LONGDOC_AUTO_CONT_MAX, 4);
});

test("longdoc E2E writes .md via patchFiles, records per-chapter evidence, avoids concise prompt, and preserves partial on failure", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  const auditEvents = [];
  const gh = makeGithubFake();
  const envRef = { env: null };
  const tasksBinding = makeMemoryTasksBinding(envRef);
  const promptsSeen = [];
  let llmCall = 0;

  try {
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      if (s === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-ld", kty: "RSA" }] });
      }
      const reqBody = JSON.parse(init.body);
      promptsSeen.push(reqBody.messages.map((m) => m.content).join("\n"));
      llmCall += 1;
      // Call 1: chapter outline; long documents bypass the generic dynamic step planner.
      if (llmCall === 1) {
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                filename: "docs/consensus.md",
                chapters: [
                  { title: "背景与问题定义", summary: "说明背景", targetChars: 2200 },
                  { title: "核心机制与演进", summary: "说明机制", targetChars: 2200 },
                ],
              }),
            },
          }],
        });
      }
      // Call 4: Chapter 1 part 1 (length truncated)
      if (llmCall === 2) {
        return Response.json({ choices: [{ message: { content: "## 背景与问题定义\n\n" + makeRichParagraphs("背景分析：", 1, 1200) }, finish_reason: "length" }] });
      }
      // Call 5: Chapter 1 part 2 (completed)
      if (llmCall === 3) {
        return Response.json({ choices: [{ message: { content: makeRichParagraphs("容错边界：", 1, 1100) + "\n<!-- CHAPTER_COMPLETE -->" }, finish_reason: "stop" }] });
      }
      // Call 6: Chapter 2 completes
      return Response.json({ choices: [{ message: { content: "## 核心机制与演进\n\n" + makeRichParagraphs("核心机制：", 1, 2200) + "\n<!-- CHAPTER_COMPLETE -->" }, finish_reason: "stop" }] });
    };

    const env = {
      ...githubAppTestBindings([REPO]),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: REPO,
      PROVIDER: "groq",
      GROQ_KEYS: "gsk-key-1",
      OPENROUTER_KEYS: "or-key-1",
      MCP_DISPATCH_TOKEN: "mcp-tok",
      TASKS: tasksBinding,
      MY_GITHUB_MCP: gh.mcp,
      AUDIT: {
        idFromName: (k) => k,
        get: () => ({
          async fetch(url, init) {
            auditEvents.push(await new Request(url, init).json());
            return Response.json({ ok: true }, { status: 201 });
          },
        }),
      },
    };
    envRef.env = env;

    assert.equal(isLongDocRequest("写一篇4000字关于分布式共识算法演进的论文，写入 docs/consensus.md，包含背景、核心机制两部分"), true);
    assert.equal(isLongDocRequest("在 docs/guide.md 新增一行说明"), false);

    const createRes = await worker.fetch(new Request("https://v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-access-jwt-assertion": auth.jwt },
      body: JSON.stringify({
        message: "写一篇4000字关于分布式共识算法演进的论文，写入 docs/consensus.md，包含背景、核心机制两部分",
        repo: REPO,
      }),
    }), env);
    assert.equal(createRes.status, 202);
    const created = await createRes.json();
    assert.equal(created.kind, "work");
    assert.equal(promptsSeen.some((p) => p.includes("concise engineering assistant")), false);

    const stub = tasksBinding.get("user-ld\u0000" + REPO + "\u0000" + created.taskId);
    await stub.runAlarm();
    assert.equal(promptsSeen.some((p) => p.includes("必须交付完整成品正文")), true);

    const taskRes = await worker.fetch(new Request("https://v2.example/api/tasks/" + created.taskId + "?repo=" + encodeURIComponent(REPO), {
      headers: { "cf-access-jwt-assertion": auth.jwt },
    }), env);
    const finalTask = await taskRes.json();
    assert.equal(finalTask.status, "AWAITING_APPROVAL");
    assert.equal(finalTask.longDocEvidence.length, 2);
    assert.equal(finalTask.longDocEvidence[0].continuations, 1);
    assert.equal(finalTask.longDocEvidence[0].targetChars, 2200);
    assert.ok(finalTask.longDocEvidence[0].actualChars >= 2000);
    assert.equal(finalTask.longDocEvidence[0].finishReason, "stop");
    assert.equal(auditEvents.filter((e) => e.type === "longdoc.chapter.completed").length, 2);
    const writtenMd = gh.files.get("docs/consensus.md") || "";
    assert.ok(writtenMd.includes("## 背景与问题定义"));
    assert.ok(writtenMd.includes("## 核心机制与演进"));
    assert.equal(writtenMd.includes("CHAPTER_COMPLETE"), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("mid-chapter interruption writes partial .md to branch and saves resumable longDocState", async () => {
  const origFetch = globalThis.fetch;
  const auth = await makeAccessFixture();
  const auditEvents = [];
  const gh = makeGithubFake();
  const envRef = { env: null };
  const tasksBinding = makeMemoryTasksBinding(envRef);
  let llmCall = 0;

  try {
    globalThis.fetch = async (url) => {
      if (String(url) === auth.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [{ ...auth.pubJwk, kid: "kid-ld", kty: "RSA" }] });
      }
      llmCall += 1;
      if (llmCall === 1) return Response.json({ choices: [{ message: { content: JSON.stringify({ chapters: [{ title: "第一章", summary: "", targetChars: 2200 }] }) } }] });
      if (llmCall === 2) {
        return Response.json({ choices: [{ message: { content: "## 第一章\n\n已生成的珍贵半章正文绝对不能丢失。" + makeRichParagraphs("局部：", 1, 900) }, finish_reason: "length" }] });
      }
      return new Response("upstream failure", { status: 500 });
    };

    const env = {
      ...githubAppTestBindings([REPO]),
      CF_ACCESS_TEAM_DOMAIN: auth.issuer,
      CF_ACCESS_AUD: auth.aud,
      AUTH_ALLOWED_REPOS: REPO,
      PROVIDER: "groq",
      GROQ_KEYS: "gsk-key-1",
      MCP_DISPATCH_TOKEN: "mcp-tok",
      TASKS: tasksBinding,
      MY_GITHUB_MCP: gh.mcp,
      AUDIT: {
        idFromName: (k) => k,
        get: () => ({
          async fetch(url, init) {
            auditEvents.push(await new Request(url, init).json());
            return Response.json({ ok: true }, { status: 201 });
          },
        }),
      },
    };
    envRef.env = env;

    const createRes = await worker.fetch(new Request("https://v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-access-jwt-assertion": auth.jwt },
      body: JSON.stringify({ message: "撰写一篇长篇技术报告并写入 docs/partial.md", repo: REPO }),
    }), env);
    const created = await createRes.json();
    const stub = tasksBinding.get("user-ld\u0000" + REPO + "\u0000" + created.taskId);
    await stub.runAlarm();

    const taskRes = await worker.fetch(new Request("https://v2.example/api/tasks/" + created.taskId + "?repo=" + encodeURIComponent(REPO), {
      headers: { "cf-access-jwt-assertion": auth.jwt },
    }), env);
    const task = await taskRes.json();
    assert.equal(task.status, "FAILED");
    assert.ok(gh.files.get("docs/partial.md")?.includes("已生成的珍贵半章正文绝对不能丢失"));
    assert.ok(task.longDocState?.partialChapterText?.includes("已生成的珍贵半章正文绝对不能丢失"));
    assert.equal(auditEvents.some((e) => e.type === "longdoc.partial.preserved"), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});
