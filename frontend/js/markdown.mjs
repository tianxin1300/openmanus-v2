import { appendHighlightedLine } from "./syntax.mjs";
import {
  buildPrDot,
  classifyBacktickToken,
  extractPrUrlInfo,
  inferPrStatus,
  renderClassifiedToken,
} from "./inline-tokens.mjs";

export function isSafeHttpUrl(raw) {
  try { const u = new URL(String(raw || "")); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; }
}
function copyText(text, btn) {
  const value = String(text || "");
  const done = () => {
    if (!btn) return;
    const label = btn.querySelector?.(".code-copy-label") || btn;
    const prev = label.textContent;
    label.textContent = "Copied";
    btn.classList.add("copied");
    setTimeout(() => {
      label.textContent = prev;
      btn.classList.remove("copied");
    }, 1400);
  };
  if (navigator?.clipboard?.writeText) {
    navigator.clipboard.writeText(value).then(done).catch(() => {});
  }
}

function clauseBefore(text, idx) {
  const prefix = text.slice(Math.max(0, idx - 24), idx);
  const parts = prefix.split(/[，,。；;\n]/);
  return parts[parts.length - 1] || prefix;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function appendPlainWithTokens(parent, chunk, ctx) {
  const repos = (Array.isArray(ctx?.knownRepos) ? ctx.knownRepos : []).filter(Boolean).map(escapeRe);
  const repoAlt = repos.length ? repos.join("|") + "|" : "";
  const re = new RegExp(
    "(" +
      repoAlt +
      "PR\\s*#\\d+|(?:code|feat|fix|work|chore|docs|refactor|hotfix)\\/[A-Za-z0-9._\\/-]+|(?:src|frontend|tests|scripts|docs|\\.github)\\/[A-Za-z0-9._\\/-]+|[A-Za-z0-9_.-]+\\.(?:mjs|cjs|js|jsx|ts|tsx|css|html|json|md|yml|yaml|toml|sh)|\\b[a-f0-9]{40}\\b|\\b[a-f0-9]{7,12}\\b)",
    "gi"
  );
  let last = 0;
  for (const m of chunk.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) parent.append(document.createTextNode(chunk.slice(last, idx)));
    const val = m[0];
    if (/^\d+$/.test(val)) {
      parent.append(document.createTextNode(val));
    } else {
      const ctxSlice = clauseBefore(chunk, idx);
      const info = classifyBacktickToken(val, ctx, ctxSlice);
      if (info.kind === "code") parent.append(document.createTextNode(val));
      else parent.append(renderClassifiedToken(info, ctx));
    }
    last = idx + val.length;
  }
  if (last < chunk.length) parent.append(document.createTextNode(chunk.slice(last)));
}

function appendInline(parent, text, ctx = {}) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s<>()]+|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > last) appendPlainWithTokens(parent, text.slice(last, idx), ctx);
    const token = match[0];
    const surrounding = clauseBefore(text, idx);
    if (token.startsWith("`") && token.endsWith("`")) {
      const inner = token.slice(1, -1);
      parent.append(renderClassifiedToken(classifyBacktickToken(inner, ctx, surrounding), ctx));
    } else if (token.startsWith("**") && token.endsWith("**")) {
      const strong = document.createElement("strong");
      strong.className = "md-strong";
      strong.textContent = token.slice(2, -2);
      parent.append(strong);
    } else if (token.startsWith("[")) {
      const mid = token.indexOf("](");
      const label = token.slice(1, mid);
      const href = token.slice(mid + 2, -1);
      if (!isSafeHttpUrl(href)) { parent.append(document.createTextNode(label)); last = idx + token.length; continue; }
      const prInfo = extractPrUrlInfo(href);
      if (prInfo) {
        const wrap = document.createElement("span");
        wrap.className = "inline-pr-wrap";
        wrap.append(buildPrDot(inferPrStatus(prInfo.number, ctx, surrounding)));
        const link = document.createElement("a");
        link.className = "inline-link inline-pr";
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = label;
        wrap.append(link);
        parent.append(wrap);
      } else {
        const link = document.createElement("a");
        link.className = "inline-link";
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = label;
        parent.append(link);
      }
    } else {
      if (!isSafeHttpUrl(token)) { parent.append(document.createTextNode(token)); last = idx + token.length; continue; }
      const prInfo = extractPrUrlInfo(token);
      if (prInfo) {
        const wrap = document.createElement("span");
        wrap.className = "inline-pr-wrap";
        wrap.append(buildPrDot(inferPrStatus(prInfo.number, ctx, surrounding)));
        const link = document.createElement("a");
        link.className = "inline-link inline-pr";
        link.href = token;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "PR #" + prInfo.number;
        wrap.append(link);
        parent.append(wrap);
      } else {
        const link = document.createElement("a");
        link.className = "inline-link";
        link.href = token;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = token;
        parent.append(link);
      }
    }
    last = idx + token.length;
  }
  if (last < text.length) appendPlainWithTokens(parent, text.slice(last), ctx);
}

function makeCodeBlock(lang, codeText) {
  const cleanLang = (lang || "text").trim() || "text";
  const wrap = document.createElement("div");
  wrap.className = "code-card";
  const head = document.createElement("div");
  head.className = "code-card-head";
  const tag = document.createElement("span");
  tag.className = "code-lang";
  tag.textContent = cleanLang;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "code-copy-btn";
  btn.setAttribute("aria-label", "Copy code");
  btn.textContent = "Copy";
  btn.addEventListener("click", () => copyText(codeText, btn));
  head.append(tag, btn);
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  const lines = String(codeText ?? "").split("\n");
  lines.forEach((line, idx) => {
    appendHighlightedLine(code, line, "code." + cleanLang);
    if (idx < lines.length - 1) code.append(document.createTextNode("\n"));
  });
  pre.append(code);
  wrap.append(head, pre);
  return wrap;
}

function appendTextBlock(root, block, ctx) {
  const lines = block.split("\n");
  let list = null;
  let listTag = "";
  const flushList = () => { if (list) { root.append(list); list = null; listTag = ""; } };
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    const p = document.createElement("p");
    appendInline(p, para.join("\n"), ctx);
    root.append(p);
    para = [];
  };

  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushPara(); flushList();
      const h = document.createElement("h" + Math.min(6, heading[1].length + 1));
      h.className = "md-heading";
      appendInline(h, heading[2], ctx);
      root.append(h);
      continue;
    }
    const bq = line.match(/^>\s?(.*)$/);
    if (bq) { flushPara(); flushList(); const q = document.createElement("blockquote"); q.className = "md-quote"; appendInline(q, bq[1], ctx); root.append(q); continue; }
    const ul = line.match(/^[-*]\s+(.+)$/);
    if (ul) {
      flushPara();
      if (listTag !== "ul") { flushList(); listTag = "ul"; list = document.createElement("ul"); list.className = "md-list"; }
      const li = document.createElement("li");
      appendInline(li, ul[1], ctx);
      list.append(li);
      continue;
    }
    const ol = line.match(/^\d+\.\s+(.+)$/);
    if (ol) {
      flushPara();
      if (listTag !== "ol") { flushList(); listTag = "ol"; list = document.createElement("ol"); list.className = "md-list"; }
      const li = document.createElement("li");
      appendInline(li, ol[1], ctx);
      list.append(li);
      continue;
    }
    flushList();
    if (!line.trim()) flushPara();
    else para.push(line);
  }
  flushPara();
  flushList();
}

export function renderMarkdown(root, text, ctx = {}) {
  root.replaceChildren();
  const src = String(text ?? "").replace(/\r\n/g, "\n");
  const fenceRe = /```([A-Za-z0-9_.-]*)\n([\s\S]*?)```/g;
  let last = 0;
  for (const match of src.matchAll(fenceRe)) {
    const idx = match.index ?? 0;
    if (idx > last) appendTextBlock(root, src.slice(last, idx), ctx);
    root.append(makeCodeBlock(match[1], match[2].replace(/\n$/, "")));
    last = idx + match[0].length;
  }
  if (last < src.length) appendTextBlock(root, src.slice(last), ctx);
}
