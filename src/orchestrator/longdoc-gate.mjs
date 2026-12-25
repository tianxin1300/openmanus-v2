export const LONGDOC_MAX_TOKENS = 4096;
export const LONGDOC_CHAPTER_MIN_CHARS = 2000;
export const LONGDOC_CHAPTER_MAX_CHARS = 3000;
export const LONGDOC_AUTO_CONT_MAX = 4;
export const LONGDOC_CHAPTER_COMPLETE_MARKER = "<!-- CHAPTER_COMPLETE -->";
export const LONGDOC_DEFAULT_TIMEOUT_MS = 60000;

export const LONGDOC_SYSTEM_RULES = [
  "【交付动词硬约束】用户要求「写 / 起草 / 生成 / 撰写」时，必须交付完整成品正文；禁止写作思路、大纲、框架、模板或「可以这样写」的建议。",
  "【杜绝空壳与占位符】严禁出现占位符（TODO、XXX、待补充、待填写、略、...、[此处填写]、<placeholder>、【待补充】、【略】）；严禁只有标题或空章节而无实质正文。",
  "【篇幅与结构完成度】若用户指定总字数或篇幅，实际有效正文不得少于指定字数的 90%；若用户指定多部分结构，每部分都必须有充实完整的实质正文，不能只有标题。",
  "【分章落盘与续写标记】长文每章目标 2000-3000 字，写入任务分支 .md 文件；本章节未完整写完前不许写结论或结束语；仅当本章节完整结束时，在最后一行输出 <!-- CHAPTER_COMPLETE -->。",
].join("\n");

export const LONGDOC_CHAT_GUARD_PROMPT = [
  "You are handling a long-form document or structured deliverable request.",
  LONGDOC_SYSTEM_RULES,
  "If a repository is bound, long-form articles/novels/papers/reports must be written in full as .md file(s) on the task branch with only a concise summary and file entry in chat.",
].join("\n\n");

const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

export function parseRequestedCharCount(str) {
  const s = String(str || "");
  const mWan = /(\d+(?:\.\d+)?|[一二两三四五六七八九十]+)\s*万\s*(?:个?(?:汉字|中文)?字|words?|characters?)/i.exec(s);
  if (mWan) {
    const raw = mWan[1];
    const num = /^\d/.test(raw) ? Number(raw) : (CN_DIGIT[raw] ?? 1);
    if (Number.isFinite(num) && num > 0) return Math.round(num * 10000);
  }
  const mQian = /(\d+(?:\.\d+)?|[一二两三四五六七八九十]+)\s*千\s*(?:个?(?:汉字|中文)?字|words?|characters?)/i.exec(s);
  if (mQian) {
    const raw = mQian[1];
    const num = /^\d/.test(raw) ? Number(raw) : (CN_DIGIT[raw] ?? 2);
    if (Number.isFinite(num) && num > 0) return Math.round(num * 1000);
  }
  const mDigits = /(\d{3,6})\s*(?:个?(?:汉字|中文)?字|words?|characters?)/i.exec(s);
  if (mDigits) {
    const n = Number(mDigits[1]);
    if (Number.isFinite(n) && n >= 300) return n;
  }
  return 0;
}

export function isLongDocRequest(message, task = null) {
  if (task?.longDoc?.enabled) return true;
  const text = String(message || "").trim();
  if (!text) return false;
  const negative = /(?:不要|别|不必|无需|不需要|不用|不想|拒绝|避免)(?:再)?\s*(?:给我|帮我)?\s*(?:写|撰写|起草|生成)?\s*(?:一篇|一份|个)?\s*(?:长文|文章|论文|小说|报告)/i;
  if (negative.test(text)) return false;
  const outlineOnly = /(?:只要|只给|仅列出?|先出)(?:一份|一个)?(?:提纲|大纲|目录|思路)/i.test(text)
    && !/(?:完整正文|写成文|写完整|每章|字)/.test(text);
  if (outlineOnly) return false;

  const hasLongNoun = /(?:长文|长篇|小说|论文|毕业论文|学位论文|研究报告|分析报告|长报告|调研报告|技术报告|白皮书|说明书|计划书|专题文章|专栏|散文|长文章|\bnovel\b|\bthesis\b|\bdissertation\b|\bwhitepaper\b|\blong[- ]form\b)/i.test(text);
  const hasWritingVerb = /(?:写|撰写|创作|起草|编写|续写|扩写|生成|整理成文|输出成文|\bwrite\b|\bdraft\b|\bcompose\b|\bauthor\b|\bgenerate\b)/i.test(text);
  const hasGeneralArticle = /(?:文章|报告|故事|章节|正文|\bpaper\b|\bessay\b|\barticle\b|\breport\b|\bchapter\b)/i.test(text);
  const requestedChars = parseRequestedCharCount(text);
  const hasMultiPartWriting = hasWritingVerb && /(?:分章|共?\s*[二三四五六七八九十\d]+\s*章|包含.{1,60}(?:部分|章节)|(?:部分|章节).{1,40}(?:每部分|每章))/i.test(text);

  const minorEditOnly = /(?:新增一行|加一行|改一行|修(?:复|改).*错别字|\bfix typo\b|\badd a note\b)/i.test(text) && requestedChars < 500 && !hasLongNoun;
  if (minorEditOnly) return false;

  const hasCodeTarget = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|css|html|json|ya?ml)\b/i.test(text);
  if (hasCodeTarget && !hasLongNoun && requestedChars < 800) return false;

  if (hasLongNoun && hasWritingVerb) return true;
  if (hasWritingVerb && requestedChars >= 800) return true;
  if (hasWritingVerb && hasGeneralArticle && (requestedChars >= 500 || hasMultiPartWriting)) return true;
  if (hasMultiPartWriting) return true;
  return false;
}

function parseRequiredParts(text) {
  const parts = [];
  const seen = new Set();
  const push = (label) => {
    const clean = String(label || "").replace(/^[「『"'\s]+|[」』"'\s。.，,]+$/g, "").trim();
    if (!clean || clean.length > 40 || seen.has(clean)) return;
    seen.add(clean);
    parts.push(clean);
  };
  const m = /(?:包含|包括|分为|分成|涵盖)\s*([^。！？\n]{2,120}?)(?:等)?(?:[一二三四五六七八九十\d]+\s*(?:个)?(?:部分|章节|大块|模块))/i.exec(text);
  if (m) {
    for (const seg of m[1].split(/[、,，和及与/]/)) push(seg);
  }
  return parts.slice(0, 12);
}

export function resolveUniqueLongDocPath(candidatePath, existingPaths = [], taskId = "") {
  const existing = new Set((Array.isArray(existingPaths) ? existingPaths : []).map((p) => String(p || "").trim()));
  const basePath = String(candidatePath || "").trim() || "docs/新论文.md";
  if (!existing.has(basePath)) return basePath;
  const dot = basePath.lastIndexOf(".");
  const stem = dot > basePath.lastIndexOf("/") ? basePath.slice(0, dot) : basePath;
  const ext = dot > basePath.lastIndexOf("/") ? basePath.slice(dot) : ".md";
  const shortId = String(taskId || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 6);
  if (shortId && !existing.has(stem + "-" + shortId + ext)) return stem + "-" + shortId + ext;
  for (let i = 2; i <= 99; i++) {
    const next = stem + "-" + i + ext;
    if (!existing.has(next)) return next;
  }
  return stem + "-" + Date.now() + ext;
}

export function extractTargetFilename(text, taskId = "") {
  const source = String(text || "").trim();
  const explicit = /\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.md)\b/i.exec(source);
  if (explicit) {
    const path = explicit[1].replace(/^\/+/, "");
    if (!path.includes("..")) return path;
  }
  const quoted = source.match(/[《「“"']([^》」”"']{2,80})[》」”"']/u);
  const titled = source.match(/(?:标题|题目|论文名|文章名|报告名)\s*[：:]\s*([^，。！？\n]{2,80})/u);
  let title = (titled?.[1] || quoted?.[1] || "").trim();
  if (!title) {
    title = source
      .replace(/^(?:请|帮我|给我)?\s*(?:写|撰写|创作|起草|编写|生成|整理成文)\s*(?:一篇|一份|一个)?/u, "")
      .replace(/^(?:关于|围绕|基于)\s*/u, "")
      .replace(/(?:的)?(?:毕业论文|学位论文|论文|研究报告|分析报告|报告|白皮书|长文|文章|小说)\s*.*$/u, "")
      .split(/[，。！？\n,;；]/u)[0]
      .trim();
  }
  title = title.replace(/^(?:关于|围绕|基于)\s*/u, "").replace(/^(?:写|撰写|创作|起草|编写|生成)\s*/u, "");
  const slug = title
    .replace(/[^\p{L}\p{N}._ -]+/gu, "")
    .trim()
    .replace(/\s+/gu, "-")
    .replace(/-+/g, "-")
    .slice(0, 72)
    .replace(/^[.-]+|[.-]+$/g, "");
  const shortId = String(taskId || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 6);
  return "docs/" + (slug || (shortId ? "新论文-" + shortId : "新论文")) + ".md";
}

export function extractLongDocSpec(instruction, attachments = [], taskId = "") {
  const text = String(instruction || "").trim();
  const enabled = isLongDocRequest(text);
  const targetTotalChars = parseRequestedCharCount(text);
  const minTotalChars = targetTotalChars > 0 ? Math.ceil(targetTotalChars * 0.9) : 0;
  const requiredParts = parseRequiredParts(text);
  const targetPath = extractTargetFilename(text, taskId);
  return {
    enabled,
    targetTotalChars,
    minTotalChars,
    requiredParts,
    targetPath,
    attachmentCount: Array.isArray(attachments) ? attachments.length : 0,
  };
}

export function overlapCut(prev, next) {
  const a = String(prev || "");
  const b = String(next || "");
  const max = Math.min(a.length, b.length, 200);
  for (let k = max; k >= 8; k--) {
    if (a.endsWith(b.slice(0, k))) return k;
  }
  return 0;
}

export function stripChapterMarker(text) {
  const raw = String(text || "");
  const complete = /<!--\s*CHAPTER_COMPLETE\s*-->/i.test(raw);
  const clean = raw.replace(/\s*<!--\s*CHAPTER_COMPLETE\s*-->\s*/gi, "").trim();
  return { text: clean, complete };
}

export function appendProsePiece(prev, nextRaw) {
  const { text: cleanPiece, complete } = stripChapterMarker(nextRaw);
  if (!cleanPiece) return { text: String(prev || ""), complete, addedChars: 0 };
  const base = String(prev || "");
  if (!base) return { text: cleanPiece, complete, addedChars: Array.from(cleanPiece).length };
  let cut = overlapCut(base, cleanPiece);
  let trimmedBase = base;
  let workingPiece = cleanPiece;
  if (!cut) {
    const bTrim = base.replace(/[ \t]+$/, "");
    const pTrim = cleanPiece.replace(/^[ \t]+/, "");
    const altCut = overlapCut(bTrim, pTrim);
    if (altCut > 0) {
      trimmedBase = bTrim;
      workingPiece = pTrim;
      cut = altCut;
    }
  }
  const add = workingPiece.slice(cut);
  if (!add) return { text: base, complete, addedChars: 0 };
  const separator = /\n\s*$/.test(trimmedBase) ? "" : (trimmedBase.endsWith("。") || trimmedBase.endsWith(".") ? "\n\n" : "");
  const combined = trimmedBase + separator + add;
  return { text: combined, complete, addedChars: Array.from(add).length };
}

export function findPlaceholders(content) {
  const text = String(content || "");
  const patterns = [
    /\bTODO\b/gi,
    /\bXXX\b/g,
    /<placeholder>/gi,
    /\bplaceholder\b/gi,
    /\[此处填写\]/g,
    /【待补充】/g,
    /【略】/g,
    /待补充/g,
    /待填写/g,
    /此处省略/g,
    /以下略/g,
    /(?:^|[\s（(【\[])略(?=$|[\s）)】\]。.])/gm,
    /^\s*(?:#{1,6}\s+.*|[-*+]\s+.*|\d+[.、]\s+.*)?\.{3}\s*$/gm,
    /^\s*(?:\.{3}|…+)\s*$/gm,
  ];
  const found = [];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) found.push(...m.map((s) => s.trim()));
  }
  return [...new Set(found)];
}

export function stripCommentsAndWhitespace(text) {
  return String(text || "").replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, "");
}

function parseSections(content) {
  const lines = String(content || "").split(/\r?\n/);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const h = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (h) {
      if (current) sections.push(current);
      current = { level: h[1].length, title: h[2].trim(), bodyLines: [] };
    } else if (current) {
      current.bodyLines.push(line);
    }
  }
  if (current) sections.push(current);
  return sections.map((s, idx) => {
    const bodyText = s.bodyLines.join("\n").trim();
    const next = sections[idx + 1] || null;
    const hasChildHeading = Boolean(next && next.level > s.level);
    return { ...s, bodyChars: Array.from(stripCommentsAndWhitespace(bodyText)).length, hasChildHeading };
  });
}

function detectTemplateOrOutline(content, charCount) {
  const text = String(content || "");
  if (/(?:写作思路|大纲如下|提纲如下|模板如下|框架模板|（本节写[^）]{0,20}字）|\[写[^\]]{0,20}字\])/.test(text)) {
    return "explicit_template_or_outline_phrase";
  }
  const nonEmpty = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length < 10) return "";
  let outlineLines = 0;
  let substantiveProseChars = 0;
  let nonHeadingChars = 0;
  let nonHeadingCount = 0;
  for (const line of nonEmpty) {
    const isHeading = /^#{1,6}\s+/.test(line);
    const isBullet = /^(?:[-*+]|\d+[.)、])\s+/.test(line);
    const plain = line.replace(/^#{1,6}\s+|^(?:[-*+]|\d+[.)、])\s+/, "").trim();
    if (!isHeading) {
      nonHeadingCount += 1;
      nonHeadingChars += Array.from(stripCommentsAndWhitespace(plain)).length;
    }
    const hasEndPunct = /[。！？.!?]$/.test(plain);
    const plainLen = Array.from(plain).length;
    if (isHeading || (isBullet && plainLen < 55) || (!hasEndPunct && plainLen < 35)) {
      outlineLines += 1;
    } else if (!isHeading && (plainLen >= 40 || (hasEndPunct && plainLen >= 25))) {
      substantiveProseChars += Array.from(stripCommentsAndWhitespace(plain)).length;
    }
  }
  const outlineRatio = outlineLines / nonEmpty.length;
  const avgLineLen = nonHeadingCount > 0 ? nonHeadingChars / nonHeadingCount : 0;
  if (nonEmpty.length >= 15 && (outlineRatio > 0.68 || (substantiveProseChars < 500 && charCount < 1800) || (avgLineLen < 28 && charCount < 1800))) {
    return "outline_density_rejected";
  }
  return "";
}

export function validateProseAcceptance(content, options = {}) {
  const clean = stripChapterMarker(content).text;
  const charCount = Array.from(stripCommentsAndWhitespace(clean)).length;
  const lineCount = clean ? clean.split(/\r?\n/).length : 0;
  const minChars = Number(options.minChars || 0);
  const minSectionChars = Number.isFinite(Number(options.minSectionChars)) ? Number(options.minSectionChars) : 80;
  const minPartChars = Number.isFinite(Number(options.minPartChars)) ? Number(options.minPartChars) : 100;
  const requiredParts = Array.isArray(options.requiredParts) ? options.requiredParts.filter(Boolean) : [];

  if (!clean) {
    return { ok: false, reason: "empty_content", charCount: 0, lineCount: 0, placeholders: [], emptySections: [], missingParts: requiredParts };
  }
  const placeholders = findPlaceholders(clean);
  if (placeholders.length) {
    return { ok: false, reason: "placeholder_detected:" + placeholders[0], charCount, lineCount, placeholders, emptySections: [], missingParts: [] };
  }
  const templateReason = detectTemplateOrOutline(clean, charCount);
  if (templateReason) {
    return { ok: false, reason: templateReason, charCount, lineCount, placeholders: [], emptySections: [], missingParts: [] };
  }
  const sections = parseSections(clean);
  const emptySections = sections
    .filter((s) => !s.hasChildHeading && s.bodyChars < minSectionChars)
    .map((s) => s.title);
  if (emptySections.length) {
    return { ok: false, reason: "empty_section:" + emptySections[0], charCount, lineCount, placeholders: [], emptySections, missingParts: [] };
  }
  const missingParts = [];
  for (const part of requiredParts) {
    const matched = sections.filter((s) => s.title.includes(part));
    if (!matched.length) {
      missingParts.push(part);
      continue;
    }
    const secIdx = sections.indexOf(matched[0]);
    let subtreeChars = matched[0].bodyChars;
    for (let j = secIdx + 1; j < sections.length && sections[j].level > matched[0].level; j++) {
      subtreeChars += sections[j].bodyChars;
    }
    if (subtreeChars < minPartChars) missingParts.push(part);
  }
  if (missingParts.length) {
    return { ok: false, reason: "missing_or_empty_part:" + missingParts[0], charCount, lineCount, placeholders: [], emptySections: [], missingParts };
  }
  if (minChars > 0 && charCount < minChars) {
    return { ok: false, reason: "insufficient_length:" + charCount + "<" + minChars, charCount, lineCount, placeholders: [], emptySections: [], missingParts: [] };
  }
  return { ok: true, reason: "accepted", charCount, lineCount, placeholders: [], emptySections: [], missingParts: [] };
}
