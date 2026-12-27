import { renderMarkdown } from "./markdown.mjs";
import { createIcon, shortModelName } from "./icons.mjs";
import { createChangedFilesCard } from "./changed-files-card.mjs";

// The real timestamp of the assistant reply a chat/approval response just
// persisted: the matching turn's assistant message in the returned task
// record. Returns "" when the response carries no persisted message, so the
// caller stamps the live render time instead of inventing a server time.
export function messageAtFromResult(result, turnId = "") {
  const messages = Array.isArray(result?.task?.messages) ? result.task.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== "assistant" || !m.at) continue;
    if (turnId && m.turnId && m.turnId !== turnId) continue;
    return m.at;
  }
  return "";
}

export function formatTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function createWelcomeElement() {
  const welcome = document.createElement("div");
  welcome.id = "welcome";
  welcome.className = "welcome welcome-blank";
  return welcome;
}

export function createMessageElement({ role, text, meta = {}, fallbackPrompt = "", onRetry, onOpenDiffFile, onOpenFilePath, knownRepos = [], repo = "", prStatuses = {} }) {
  const raw = String(text ?? "");
  const wrap = document.createElement("article");
  wrap.className = "message " + role;
  if (meta.turnId) wrap.dataset.turnId = String(meta.turnId);

  const body = document.createElement("div");
  body.className = "msg-body";
  if (role === "assistant") {
    renderMarkdown(body, raw, {
      onOpenFilePath: (path) => onOpenFilePath?.(path),
      knownRepos: Array.isArray(meta.knownRepos) ? meta.knownRepos : knownRepos,
      repo: meta.repo || repo,
      prStatuses: { ...(prStatuses || {}), ...(meta.prStatuses || {}) },
      defaultPrStatus: meta.defaultPrStatus || "",
    });
  } else {
    body.textContent = raw;
  }
  wrap.append(body);

  if (role === "assistant" && Array.isArray(meta.diff) && meta.diff.length > 0) {
    const card = createChangedFilesCard({
      diff: meta.diff,
      initiallyExpanded: Boolean(meta.expandDiffCard),
      onOpenFile: (file, allFiles) => onOpenDiffFile?.(file, allFiles),
    });
    if (card) wrap.append(card);
  }

  const isLongUser = role === "user" && (raw.length > 220 || raw.split("\n").length > 5);
  if (isLongUser) {
    body.classList.add("collapsible", "collapsed");
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "collapse-toggle";
    toggle.textContent = "展开全文";
    toggle.addEventListener("click", () => {
      const collapsed = body.classList.toggle("collapsed");
      toggle.textContent = collapsed ? "展开全文" : "收起";
    });
    wrap.append(toggle);
  }

  const actions = document.createElement("div");
  actions.className = "msg-actions";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "msg-icon-btn";
  copyBtn.title = "复制";
  copyBtn.setAttribute("aria-label", "复制消息");
  copyBtn.append(createIcon("copy", 13));
  copyBtn.addEventListener("click", () => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(raw).then(() => {
        copyBtn.replaceChildren(createIcon("check", 13));
        setTimeout(() => { copyBtn.replaceChildren(createIcon("copy", 13)); }, 1200);
      }).catch(() => {});
    }
  });

  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "msg-icon-btn";
  retryBtn.title = "重试";
  retryBtn.setAttribute("aria-label", "重试");
  retryBtn.append(createIcon("refresh", 13));
  retryBtn.addEventListener("click", () => {
    const promptText = role === "user" ? raw : (meta.retryText || fallbackPrompt);
    if (promptText) onRetry?.(promptText);
  });

  const timeEl = document.createElement("time");
  timeEl.className = "msg-time";
  timeEl.textContent = formatTime(meta.at);
  actions.append(copyBtn, retryBtn, timeEl);

  if (role === "assistant" && meta.modelUsed?.model) {
    const mEl = document.createElement("span");
    mEl.className = "msg-model";
    mEl.textContent = shortModelName(meta.modelUsed.model);
    actions.append(mEl);
  }

  wrap.append(actions);
  return wrap;
}

function el(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
export function createDocAttachmentCard(file = {}) {
  const path = String(file.path || file.name || "document.md"), name = String(file.name || path.split("/").pop() || "document.md"), content = String(file.content ?? "");
  const card = el("div", "doc-attach-card"), head = el("div", "doc-attach-head"); head.append(el("span", "doc-attach-name", name));
  if (typeof file.additions === "number" || typeof file.deletions === "number") head.append(el("span", "doc-attach-stat", "+" + (file.additions ?? 0) + " -" + (file.deletions ?? 0)));
  const actions = el("div", "doc-attach-actions"), toggleBtn = el("button", "doc-attach-btn", "展开"), dlBtn = el("button", "doc-attach-btn", "下载");
  toggleBtn.type = "button"; dlBtn.type = "button"; actions.append(toggleBtn, dlBtn); head.append(actions);
  const shortText = content.length > 240 ? content.slice(0, 240) + "…" : content, preview = el("pre", "doc-attach-preview", shortText);
  let expanded = false;
  toggleBtn.addEventListener("click", () => { expanded = !expanded; preview.textContent = expanded ? content : shortText; preview.classList?.toggle?.("expanded", expanded); toggleBtn.textContent = expanded ? "收起" : "展开"; });
  dlBtn.addEventListener("click", () => { if (typeof Blob !== "function" || typeof URL?.createObjectURL !== "function") return; const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" })), a = el("a", ""); a.href = url; a.download = name; document.body?.append?.(a); a.click?.(); a.remove?.(); setTimeout(() => URL.revokeObjectURL?.(url), 1000); });
  card.append(head, preview); return card;
}
export function enhanceMarkdownTables(root) {
  if (!root?.children) return root;
  const isSep = (r) => /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(r);
  const cells = (r) => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  for (const child of [...root.children]) {
    if (String(child.tagName || child.tag || "").toLowerCase() !== "p") continue;
    const raw = String(child.textContent || ""), lines = raw.split("\n");
    if (lines.length < 3 || !lines[0].includes("|") || !isSep(lines[1])) continue;
    const table = el("table", "md-table"), thead = el("thead"), htr = el("tr");
    for (const c of cells(lines[0])) htr.append(el("th", "", c)); thead.append(htr); table.append(thead);
    const tbody = el("tbody");
    let i = 2;
    for (; i < lines.length; i += 1) { if (!lines[i].includes("|")) break; const tr = el("tr"); for (const c of cells(lines[i])) tr.append(el("td", "", c)); tbody.append(tr); }
    table.append(tbody);
    // Text after the table in the same paragraph (no blank line) is kept as
    // a following paragraph instead of being dropped with the table lines.
    // All cell/paragraph text goes through textContent, so no HTML injection.
    const rest = lines.slice(i).join("\n").trim();
    const restEl = rest ? el("p", "", rest) : null;
    if (typeof child.replaceWith === "function") child.replaceWith(...(restEl ? [table, restEl] : [table]));
    else { const idx = root.children.indexOf(child); if (idx !== -1) root.children.splice(idx, 1, ...(restEl ? [table, restEl] : [table])); }
  }
  return root;
}
export function enhanceAssistantMessage(msgEl, generatedFiles = []) {
  if (!msgEl) return msgEl;
  const body = msgEl.querySelector?.(".msg-body"); if (body) enhanceMarkdownTables(body);
  // Attachment cards hang below the body (never paste the full document
  // into the message text); re-enhancing the same element must not stack
  // duplicate cards.
  if (Array.isArray(generatedFiles) && generatedFiles.length && !msgEl.querySelector?.(".doc-attach-card")) {
    const cards = generatedFiles.map((f) => createDocAttachmentCard(f));
    if (body?.after) body.after(...cards); else msgEl.append?.(...cards);
  }
  return msgEl;
}