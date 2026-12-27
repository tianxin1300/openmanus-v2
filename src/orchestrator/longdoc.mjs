import { LONGDOC_FAILOVER_ORDER, ResilientProvider, getProvider, listConfiguredProviders } from "../providers/index.mjs";
import { parseModelJson } from "../providers/keys.mjs";
import { normalizePureChineseTitle } from "./plan.mjs";
import {
  LONGDOC_AUTO_CONT_MAX,
  LONGDOC_CHAPTER_COMPLETE_MARKER,
  LONGDOC_CHAPTER_MAX_CHARS,
  LONGDOC_CHAPTER_MIN_CHARS,
  LONGDOC_CHAT_GUARD_PROMPT,
  LONGDOC_DEFAULT_TIMEOUT_MS,
  LONGDOC_MAX_TOKENS,
  LONGDOC_SYSTEM_RULES,
  appendProsePiece,
  extractLongDocSpec,
  findPlaceholders,
  isLongDocRequest,
  overlapCut,
  parseRequestedCharCount,
  stripChapterMarker,
  stripCommentsAndWhitespace,
  validateProseAcceptance,
} from "./longdoc-gate.mjs";

export {
  LONGDOC_AUTO_CONT_MAX,
  LONGDOC_CHAPTER_COMPLETE_MARKER,
  LONGDOC_CHAPTER_MAX_CHARS,
  LONGDOC_CHAPTER_MIN_CHARS,
  LONGDOC_CHAT_GUARD_PROMPT,
  LONGDOC_DEFAULT_TIMEOUT_MS,
  LONGDOC_MAX_TOKENS,
  LONGDOC_SYSTEM_RULES,
  appendProsePiece,
  extractLongDocSpec,
  findPlaceholders,
  isLongDocRequest,
  overlapCut,
  parseRequestedCharCount,
  stripChapterMarker,
  stripCommentsAndWhitespace,
  validateProseAcceptance,
};

export function measureLongDocWriteToVerify(finalWrittenAt, verificationStartedAt) {
  const writtenMs = Date.parse(finalWrittenAt || ""), startedMs = Date.parse(verificationStartedAt || "");
  if (!Number.isFinite(writtenMs) || !Number.isFinite(startedMs) || startedMs < writtenMs) return null;
  const writeToVerifyMs = startedMs - writtenMs;
  return { finalWrittenAt: new Date(writtenMs).toISOString(), verificationStartedAt: new Date(startedMs).toISOString(), writeToVerifyMs, exceeded: writeToVerifyMs > 30000 };
}

export function resolveLongDocProvider(env = {}, fallbackProvider = null) {
  const configured = listConfiguredProviders(env, { longDoc: true });
  if (configured.providers.length > 0) {
    return getProvider(env, {
      providerOrder: LONGDOC_FAILOVER_ORDER,
      longDoc: true,
      forceRouter: true,
    });
  }
  if (fallbackProvider && Array.isArray(fallbackProvider.groups) && fallbackProvider.groups.length > 0) {
    const rank = new Map(LONGDOC_FAILOVER_ORDER.map((p, i) => [p, i]));
    const ordered = [...fallbackProvider.groups].sort((a, b) => (rank.get(a.provider) ?? 99) - (rank.get(b.provider) ?? 99));
    return new ResilientProvider(ordered, {
      sleep: fallbackProvider.sleepFn,
      maxRetryWaitMs: fallbackProvider.maxRetryWaitMs,
      rotateKeysOn429: fallbackProvider.rotateKeysOn429,
    });
  }
  return fallbackProvider;
}

async function invokeDetailed(provider, messages, options) {
  if (typeof provider.completeDetailed === "function") {
    return provider.completeDetailed(messages, options);
  }
  const out = await provider.complete(messages, options);
  if (out && typeof out === "object" && typeof out.text === "string") return out;
  return {
    text: String(out || ""),
    finish_reason: "stop",
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    provider: provider.lastUsed?.provider || provider.provider || "unknown",
    model: provider.lastUsed?.model || provider.model || "unknown",
  };
}

export async function generateChapterWithContinuation({
  env = {},
  provider,
  instruction = "",
  chapterTitle = "正文",
  chapterIndex = 0,
  totalChapters = 1,
  chapterSummary = "",
  priorTail = "",
  initialPartial = "",
  targetChars = 2500,
  minChars = LONGDOC_CHAPTER_MIN_CHARS,
  requiredParts = [],
  timeoutMs = LONGDOC_DEFAULT_TIMEOUT_MS,
  signal = null,
  onPartial = null,
  onGateRejected = null,
  onHeartbeat = null,
  withHeartbeat = null,
  corrections = "",
}) {
  const routed = resolveLongDocProvider(env, provider);
  const modelsUsed = [];
  let chapterText = stripChapterMarker(initialPartial).text;
  let continuations = 0;
  let finishReason = "stop";
  let lastCompleteFlag = false;
  const effectiveMin = Math.max(200, Number(minChars || LONGDOC_CHAPTER_MIN_CHARS));
  const headingLine = /^#{1,3}\s+/.test(chapterTitle) ? chapterTitle : `## ${chapterTitle}`;

  const recordModel = (res) => {
    const entry = { provider: res.provider || routed.provider, model: res.model || routed.model };
    if (!modelsUsed.some((m) => m.provider === entry.provider && m.model === entry.model)) {
      modelsUsed.push(entry);
    }
  };

  const buildBaseMessages = () => [
    { role: "system", content: LONGDOC_SYSTEM_RULES },
    {
      role: "user",
      content: [
        `总任务：${instruction}`,
        corrections ? `用户后续纠偏要求（必须应用于本章）：\n${corrections}` : "",
        `当前章节：第 ${chapterIndex + 1}/${totalChapters} 章「${chapterTitle}」`,
        chapterSummary ? `本节要点：${chapterSummary}` : "",
        priorTail ? `前文结尾（供衔接，勿重复）：\n${priorTail.slice(-1200)}` : "",
        `请直接输出以「${headingLine}」开头的完整 Markdown 章节正文。目标字数 ${targetChars} 字（不少于 ${effectiveMin} 字），不得输出大纲、模板或占位符；本节未写完前不要写结束语或总结；写完后最后一行输出 ${LONGDOC_CHAPTER_COMPLETE_MARKER}。`,
      ].filter(Boolean).join("\n\n"),
    },
  ];

  const runCall = async (msgs, switchModel = false) => {
    if (typeof onHeartbeat === "function") await onHeartbeat({ phase: "模型请求已发出", provider: routed.provider, switchModel });
    const invoke = (activeSignal, switchProviderOrKey) => invokeDetailed(routed, msgs, {
      maxTokens: LONGDOC_MAX_TOKENS,
      jsonMode: false,
      temperature: 0.45,
      timeoutMs,
      signal: activeSignal || signal,
      switchProviderOrKey,
    });
    let res;
    try {
      res = withHeartbeat
        ? await withHeartbeat({ step: chapterTitle, timeoutMs, run: (activeSignal) => invoke(activeSignal, switchModel) })
        : await invoke(signal, switchModel);
    } catch (error) {
      if (error?.message === "task_cancelled" || !/timeout|provider_all_unavailable|provider_http_\d{3}|provider_network_error/i.test(String(error?.message || ""))) throw error;
      res = withHeartbeat
        ? await withHeartbeat({ step: chapterTitle, timeoutMs, run: (activeSignal) => invoke(activeSignal, true) })
        : await invoke(signal, true);
    }
    recordModel(res);
    finishReason = res.finish_reason || "stop";
    if (typeof onHeartbeat === "function") await onHeartbeat({ phase: "模型响应已返回", provider: res.provider || routed.provider });
    return res;
  };

  try {
    if (!chapterText) {
      const first = await runCall(buildBaseMessages(), false);
      const merged = appendProsePiece("", first.text);
      chapterText = merged.text;
      lastCompleteFlag = merged.complete;
    }

    for (let round = 0; round <= LONGDOC_AUTO_CONT_MAX; round++) {
      const gate = validateProseAcceptance(chapterText, { minChars: effectiveMin, requiredParts, minSectionChars: 80 });
      const needsRewrite = !gate.ok && !gate.reason.startsWith("insufficient_length:");
      const needsShortContinue = !lastCompleteFlag && gate.charCount < LONGDOC_CHAPTER_MIN_CHARS && finishReason !== "length";
      const needsContinue = finishReason === "length" || needsRewrite || !gate.ok || needsShortContinue;

      if (!needsContinue) {
        return {
          text: chapterText,
          targetChars,
          actualChars: gate.charCount,
          continuations,
          finishReason,
          gatePassed: true,
          modelsUsed,
        };
      }
      if (continuations >= LONGDOC_AUTO_CONT_MAX) {
        if (!gate.ok) {
          if (typeof onGateRejected === "function") await onGateRejected({ chapterIndex, chapterTitle, reason: gate.reason, charCount: gate.charCount });
          if (chapterText.trim() && typeof onPartial === "function") {
            await onPartial({ chapterIndex, chapterTitle, partialText: chapterText, continuations, finishReason, modelsUsed, reason: "gate_rejected:" + gate.reason });
          }
          throw new Error("longdoc_acceptance_failed:" + gate.reason);
        }
        return {
          text: chapterText,
          targetChars,
          actualChars: gate.charCount,
          continuations,
          finishReason,
          gatePassed: true,
          modelsUsed,
        };
      }

      if (!gate.ok && typeof onGateRejected === "function") {
        await onGateRejected({ chapterIndex, chapterTitle, reason: gate.reason, charCount: gate.charCount });
      }
      continuations += 1;
      const contInstruction = needsRewrite
        ? `你上一稿未通过质量验收（原因：${gate.reason}）。请严格按要求重写第 ${chapterIndex + 1} 章「${chapterTitle}」的完整成品正文（以「${headingLine}」开头），严禁大纲、模板、空章节和任何占位符，达到 ${targetChars} 字以上，写完末尾输出 ${LONGDOC_CHAPTER_COMPLETE_MARKER}。`
        : `上一轮生成尚未完整结束（原因：${finishReason === "length" ? "输出达到长度上限被截断" : gate.reason}，当前约 ${gate.charCount} 字，目标 ${targetChars} 字）。请紧接下面结尾最后一个字直接继续写本章节，不要重复已有标题和开头，不要写结论除非本节真正完结；完整结束时最后一行输出 ${LONGDOC_CHAPTER_COMPLETE_MARKER}。`;
      const contMsgs = needsRewrite
        ? buildBaseMessages().concat([{ role: "user", content: contInstruction }])
        : [
            { role: "system", content: LONGDOC_SYSTEM_RULES },
            { role: "assistant", content: chapterText.slice(-1500) },
            { role: "user", content: (corrections ? `用户后续纠偏要求（必须应用于本章）：\n${corrections}\n\n` : "") + contInstruction },
          ];

      const nextRes = await runCall(contMsgs, true);
      if (needsRewrite) {
        const cleanCandidate = stripChapterMarker(nextRes.text);
        const candidateGate = validateProseAcceptance(cleanCandidate.text, { minChars: 120, minSectionChars: 40 });
        if (cleanCandidate.text && (candidateGate.ok || candidateGate.placeholders.length === 0)) {
          chapterText = cleanCandidate.text;
          lastCompleteFlag = cleanCandidate.complete;
        }
      } else {
        const merged = appendProsePiece(chapterText, nextRes.text);
        chapterText = merged.text;
        lastCompleteFlag = merged.complete;
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.startsWith("longdoc_acceptance_failed:") && chapterText.trim() && typeof onPartial === "function") {
      await onPartial({ chapterIndex, chapterTitle, partialText: chapterText, continuations, finishReason, modelsUsed, reason: msg });
    }
    throw err;
  }
}

export async function persistMarkdownToBranch({ env, task, branch, path, content, branchSha, isNewFile, patchFiles }) {
  let patch;
  if (isNewFile) {
    patch = { action: "create", path, content };
  } else {
    const { readRepositoryFiles } = await import("../tools/github.mjs");
    const currentFiles = await readRepositoryFiles(env, task.repo, branchSha, [path], { task }).catch(() => []);
    const existing = currentFiles.find((f) => f.path === path)?.content;
    patch = typeof existing === "string" && existing.length > 0
      ? { action: "patch", path, search: existing, replace: content }
      : { action: "create", path, content };
  }
  const persisted = await patchFiles(env, task.repo, branchSha, branch, [patch], { task });
  return { ...persisted, persistedAt: new Date().toISOString() };
}

export async function preservePartialProseOnJsonError({ env, task, branch, rawText, reason = "json_parse_failed", getBranch, patchFiles, audit, save }) {
  const clean = stripChapterMarker(rawText).text;
  if (!clean || clean.length < 40) return null;
  const spec = task.longDoc || extractLongDocSpec(task.instruction, task.attachments, task.taskId);
  const path = task.longDocState?.path || spec.targetPath || "docs/新论文.md";
  const head = await getBranch(env, task.repo, branch, { task });
  const writeRes = await persistMarkdownToBranch({
    env, task, branch, path, content: clean + "\n",
    branchSha: head.commit.sha, isNewFile: !task.longDocState?.writtenToBranch, patchFiles,
  });
  const charsPreserved = Array.from(stripCommentsAndWhitespace(clean)).length;
  await audit(env, task, "longdoc.partial.preserved", { path, chapterIndex: task.longDocState?.currentChapterIndex || 0, charsPreserved, reason });
  await save(env, task, "EXECUTING", {
    headSha: writeRes.headSha,
    diff: writeRes.changes,
    longDocState: { ...(task.longDocState || {}), path, writtenToBranch: true, partialChapterText: clean },
  });
  return { path, headSha: writeRes.headSha, charsPreserved };
}

export function getLongDocCorrections(task) {
  const start = Number.isInteger(task?.turnMessageStartIndex) ? task.turnMessageStartIndex + 1 : 1;
  return (task?.messages || []).slice(start).filter((message) => message?.role === "user").map((message) => String(message?.content || "").trim()).filter(Boolean).join("\n");
}

export async function executeLongDocWorkStep({
  env, task, branch, provider, checkCancel, authorizeTask, assertInstallationAccess, audit, save, nextOpPatch, getBranch, patchFiles, onHeartbeat = null, withHeartbeat = null,
}) {
  const spec = task.longDoc || extractLongDocSpec(task.instruction, task.attachments, task.taskId);
  const targetPath = task.longDocState?.path || spec.targetPath || "docs/新论文.md";
  let chapters = Array.isArray(task.longDocState?.chapters) ? task.longDocState.chapters : null;

  if (!chapters || !chapters.length) {
    authorizeTask(task, "provider:invoke");
    let rawPlan = "";
    try {
      await save(env, task, "EXECUTING", {
        heartbeatAt: new Date().toISOString(), heartbeatStep: "拆分文章章节", heartbeatDetail: "正在确定章节结构",
      });
      const correctionText = getLongDocCorrections(task);
      const planMessages = [
        { role: "system", content: "Return JSON {chapters:[{title,summary,targetChars}]}. Split the long document into ordered chapters targeting 2000-3000 chars each. Include any user-requested parts verbatim in chapter titles. Chapter titles must be Chinese. Only return valid JSON. Apply every user correction to chapter titles, summaries and order." },
        { role: "user", content: task.instruction + (correctionText ? "\n\n用户后续纠偏要求（必须应用）：\n" + correctionText : "") },
      ];
      const planRun = (switchProviderOrKey) => withHeartbeat
        ? withHeartbeat({ step: "拆分文章章节", timeoutMs: 60000, run: (signal) => provider.complete(planMessages, { timeoutMs: 60000, signal, switchProviderOrKey }) })
        : provider.complete(planMessages, { timeoutMs: 60000, switchProviderOrKey });
      try { rawPlan = await planRun(false); }
      catch (error) {
        if (error?.message === "task_cancelled" || !/timeout|provider_all_unavailable|provider_http_\d{3}|provider_network_error/i.test(String(error?.message || ""))) throw error;
        rawPlan = await planRun(true);
      }
      await save(env, task, "EXECUTING", {
        heartbeatAt: new Date().toISOString(), heartbeatStep: "拆分文章章节", heartbeatDetail: "章节结构已返回",
      });
      const parsed = parseModelJson(rawPlan);
      const list = Array.isArray(parsed?.chapters) ? parsed.chapters : [];
      chapters = list.slice(0, 12).map((c, idx) => ({
        title: String(c?.title || `第 ${idx + 1} 章`).slice(0, 80),
        summary: String(c?.summary || "").slice(0, 300),
        targetChars: Math.max(LONGDOC_CHAPTER_MIN_CHARS, Math.min(LONGDOC_CHAPTER_MAX_CHARS, Number(c?.targetChars) || 2500)),
      }));
    } catch (error) {
      if (/provider_all_unavailable|provider_timeout|provider_http_\d{3}|provider_network_error|timeout/i.test(String(error?.message || ""))) {
        throw new Error("章节规划超时，未获得模型响应；任务停在章节规划，未开始写入正文。");
      }
      if (rawPlan && rawPlan.trim().length >= 80 && !rawPlan.trim().startsWith("{")) {
        await preservePartialProseOnJsonError({ env, task, branch, rawText: rawPlan, reason: "planner_json_parse_failed", getBranch, patchFiles, audit, save });
      }
      chapters = [];
    }
    if (!chapters.length) {
      const partCount = spec.requiredParts.length || (spec.targetTotalChars > 3500 ? Math.min(8, Math.ceil(spec.targetTotalChars / 2500)) : 1);
      chapters = Array.from({ length: partCount }, (_, idx) => ({
        title: spec.requiredParts[idx] || (partCount === 1 ? "正文" : `第 ${idx + 1} 章`),
        summary: "",
        targetChars: Math.max(LONGDOC_CHAPTER_MIN_CHARS, Math.min(LONGDOC_CHAPTER_MAX_CHARS, spec.targetTotalChars && partCount === 1 ? Math.max(LONGDOC_CHAPTER_MIN_CHARS, spec.targetTotalChars) : 2500)),
      }));
    }
    await save(env, task, "EXECUTING", {
      longDocState: { ...(task.longDocState || {}), path: targetPath, chapters, totalChapters: chapters.length, currentChapterIndex: task.longDocState?.currentChapterIndex || 0, completedChapters: task.longDocState?.completedChapters || [], chaptersEvidence: task.longDocEvidence || [] },
    });
  }

  const completed = Array.isArray(task.longDocState?.completedChapters) ? [...task.longDocState.completedChapters] : [];
  const chaptersEvidence = Array.isArray(task.longDocState?.chaptersEvidence) ? [...task.longDocState.chaptersEvidence] : [];
  let writtenToBranch = Boolean(task.longDocState?.writtenToBranch);
  let finalWrittenAt = task.longDocState?.finalWrittenAt || null;
  let lastBranchSha = task.headSha || (await getBranch(env, task.repo, branch, { task })).commit.sha;

  let chapterChanges = [];
  const composeMarkdown = (extraPartial = "") => {
    const body = [...completed.map((c) => c.text), extraPartial].filter(Boolean).join("\n\n");
    return body.endsWith("\n") ? body : body + "\n";
  };

  for (let idx = completed.length; idx < chapters.length; idx++) {
    await checkCancel(env, task);
    const ch = chapters[idx];
    const chapterName = /[\u3400-\u9fff]/u.test(String(ch.title || "")) ? normalizePureChineseTitle(ch.title) : "正文内容";
    const chapterId = "longdoc-chapter-" + (idx + 1);
    const chapterStartedAt = new Date().toISOString();
    const chapterSteps = task.steps.filter((step) => step.source === "longdoc" && step.id !== chapterId);
    const serverLead = task.steps.filter((step) => step.source === "server" && step.id === "server-branch");
    const serverTail = task.steps.filter((step) => step.source === "server" && step.id !== "server-branch");
    task.steps = [...serverLead, ...chapterSteps, {
      id: chapterId, title: "第 " + (idx + 1) + " 章：" + chapterName,
      source: "longdoc", status: "in_progress", startedAt: chapterStartedAt,
    }, ...serverTail];
    await save(env, task, "EXECUTING", {
      steps: task.steps, heartbeatAt: chapterStartedAt, heartbeatStep: "第 " + (idx + 1) + " 章：" + chapterName,
      longDocState: { ...task.longDocState, path: targetPath, totalChapters: chapters.length, currentChapterIndex: idx, completedChapters: completed, chaptersEvidence },
    });
    const perChapterMin = chapters.length === 1 && spec.minTotalChars > 0
      ? Math.max(spec.minTotalChars, LONGDOC_CHAPTER_MIN_CHARS)
      : Math.min(LONGDOC_CHAPTER_MIN_CHARS, ch.targetChars);
    const resumePartial = idx === completed.length && task.longDocState?.currentChapterIndex === idx
      ? (task.longDocState.partialChapterText || "")
      : "";
    const priorTail = completed.length ? completed[completed.length - 1].text.slice(-1200) : "";

    const chResult = await generateChapterWithContinuation({
      env, provider, instruction: task.instruction, chapterTitle: chapterName, chapterIndex: idx, totalChapters: chapters.length,
      chapterSummary: ch.summary, priorTail, initialPartial: resumePartial, targetChars: ch.targetChars, minChars: perChapterMin,
      requiredParts: chapters.length === 1 ? spec.requiredParts : [],
      corrections: getLongDocCorrections(task),
      onGateRejected: async (info) => audit(env, task, "longdoc.gate.rejected", { path: targetPath, ...info }),
      withHeartbeat,
      onHeartbeat: async (info) => {
        const at = new Date().toISOString();
        await save(env, task, "EXECUTING", { heartbeatAt: at, heartbeatStep: "第 " + (idx + 1) + " 章：" + chapterName, heartbeatDetail: info.phase });
        await audit(env, task, "task.heartbeat", { stepId: chapterId, phase: info.phase, provider: info.provider || null });
        if (typeof onHeartbeat === "function") await onHeartbeat({ ...info, stepId: chapterId });
      },
      onPartial: async (partial) => {
        await checkCancel(env, task);
        authorizeTask(task, "github:read");
        authorizeTask(task, "github:file:write");
        await assertInstallationAccess(env, task);
        const latestBranch = await getBranch(env, task.repo, branch, { task });
        const writeRes = await persistMarkdownToBranch({
          env, task, branch, path: targetPath, content: composeMarkdown(partial.partialText),
          branchSha: latestBranch.commit.sha, isNewFile: !writtenToBranch, patchFiles,
        });
        writtenToBranch = true;
        lastBranchSha = writeRes.headSha;
        const evItem = {
          chapterIndex: idx, title: chapterName, targetChars: ch.targetChars,
          actualChars: Array.from(stripCommentsAndWhitespace(partial.partialText)).length,
          continuations: partial.continuations, finishReason: partial.finishReason,
          gatePassed: false, partial: true, modelsUsed: partial.modelsUsed,
        };
        await audit(env, task, "longdoc.partial.preserved", { path: targetPath, chapterIndex: idx, title: chapterName, charsPreserved: evItem.actualChars, reason: partial.reason });
        chapterChanges = writeRes.changes || chapterChanges;
        await save(env, task, "EXECUTING", {
          steps: task.steps, heartbeatAt: new Date().toISOString(),
          headSha: lastBranchSha, diff: writeRes.changes, longDocEvidence: [...chaptersEvidence, evItem],
          longDocState: { path: targetPath, writtenToBranch: true, chapters, completedChapters: completed, currentChapterIndex: idx, partialChapterText: partial.partialText, chaptersEvidence: [...chaptersEvidence, evItem] },
        });
      },
    });

    await checkCancel(env, task);
    completed.push({ index: idx, title: chapterName, text: chResult.text });
    const ev = {
      chapterIndex: idx, title: chapterName, targetChars: chResult.targetChars, actualChars: chResult.actualChars,
      continuations: chResult.continuations, finishReason: chResult.finishReason, gatePassed: true, modelsUsed: chResult.modelsUsed,
    };
    chaptersEvidence.push(ev);

    authorizeTask(task, "github:read");
    authorizeTask(task, "github:file:write");
    await assertInstallationAccess(env, task);
    const latestBranch = await getBranch(env, task.repo, branch, { task });
    const writeRes = await persistMarkdownToBranch({
      env, task, branch, path: targetPath, content: composeMarkdown(),
      branchSha: latestBranch.commit.sha, isNewFile: !writtenToBranch, patchFiles,
    });
    writtenToBranch = true;
    lastBranchSha = writeRes.headSha;
    chapterChanges = writeRes.changes || chapterChanges;
    if (idx === chapters.length - 1) {
      if (!writeRes.persistedAt) throw new Error("longdoc_persisted_at_missing");
      finalWrittenAt = writeRes.persistedAt;
    }
    const chapterStepDone = task.steps.map((step) => step.id === chapterId ? {
      ...step, status: "completed", endedAt: new Date().toISOString(),
      durationMs: Math.max(1, Date.now() - Date.parse(step.startedAt || chapterStartedAt)),
      evidence: { headSha: lastBranchSha, path: targetPath, chars: chResult.actualChars },
    } : step);
    task.steps = chapterStepDone;
    await audit(env, task, "longdoc.chapter.completed", { path: targetPath, ...ev });
    await save(env, task, "EXECUTING", {
      steps: chapterStepDone, heartbeatAt: new Date().toISOString(),
      headSha: lastBranchSha, diff: writeRes.changes, longDocEvidence: chaptersEvidence,
      longDocState: { path: targetPath, writtenToBranch: true, chapters, totalChapters: chapters.length, completedChapters: completed, currentChapterIndex: idx + 1, partialChapterText: "", chaptersEvidence, ...(finalWrittenAt ? { finalWrittenAt } : {}) },
    });
  }

  const finalDoc = composeMarkdown();
  const totalGate = validateProseAcceptance(finalDoc, { minChars: spec.minTotalChars || 0, requiredParts: spec.requiredParts, minSectionChars: 80 });
  if (!totalGate.ok) {
    await audit(env, task, "longdoc.gate.rejected", { path: targetPath, chapterIndex: -1, reason: totalGate.reason, charCount: totalGate.charCount });
    throw new Error("longdoc_acceptance_failed:" + totalGate.reason);
  }

  const doneSteps = task.steps.map((s) => (
    s.source === "longdoc" ? { ...s, status: "completed", evidence: { headSha: lastBranchSha, paths: [targetPath], chapters: chaptersEvidence } } : s
  ));
  task.steps = doneSteps;
  const totalChars = chaptersEvidence.reduce((sum, c) => sum + (c.actualChars || 0), 0);
  const summary = `已将完整长文写入分支文件 \`${targetPath}\`（共 ${chapters.length} 章，${totalChars} 字），请在预览面板点击文件查看全文。`;
  await audit(env, task, "task.step.completed", { stepId: doneSteps.find((s) => s.source === "model")?.id || "longdoc", headSha: lastBranchSha, paths: [targetPath], chapters: chaptersEvidence });
  await save(env, task, "EXECUTING", {
    steps: doneSteps, headSha: lastBranchSha, summary, longDocEvidence: chaptersEvidence,
    longDocState: { ...task.longDocState, path: targetPath, totalChapters: chapters.length, completedChapters: completed, currentChapterIndex: chapters.length, chaptersEvidence, ...(finalWrittenAt ? { finalWrittenAt } : {}) },
    heartbeatAt: new Date().toISOString(), ...nextOpPatch(task, "task.step.completed"),
  });
  return { headSha: lastBranchSha, paths: [targetPath], chapters: chaptersEvidence, changes: chapterChanges };
}
