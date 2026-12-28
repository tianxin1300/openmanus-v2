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

// The one legacy/turn message key, shared by cache, merge and restore.
export function messageKey(message) {
  if (message?.turnId) return ["turn", message.turnId, message.role || ""].join("\u0000");
  if (Number.isFinite(message?.seq)) return ["seq", message.seq, message.role || "", message.content ?? message.text ?? ""].join("\u0000");
  return ["legacy", message?.role || "", message?.content ?? message?.text ?? "", message?.at || ""].join("\u0000");
}

// Restore-time dedupe: same key once, and adjacent same role+content
// copies (stock duplicates from older append paths) collapse to one.
export function dedupeMessages(messages, { collapseAdjacent = true } = {}) {
  const seen = new Set();
  const out = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof (message.content ?? message.text) !== "string") continue;
    const key = messageKey(message);
    if (seen.has(key)) continue;
    const prev = out[out.length - 1];
    if (collapseAdjacent && prev && prev.role === message.role
      && String(prev.content ?? prev.text ?? "") === String(message.content ?? message.text ?? "")) continue;
    seen.add(key);
    out.push(message);
  }
  return out;
}

// DOM upsert by data-turn-id + role: re-rendering a turn replaces its
// bubble in place (keeping any work-summary host) instead of appending.
export function upsertMessageElement(container, el, { role = "", turnId = "" } = {}) {
  if (!container || !el) return el;
  if (turnId) {
    const existing = [...(container.children || [])].find((node) =>
      node !== el && node?.dataset?.turnId === String(turnId)
      && (node?.dataset?.role === role || node?.classList?.contains?.(role)));
    if (existing) {
      const host = existing.querySelector?.(".work-summary, .task-summary, [data-work-summary]");
      if (host) el.querySelector?.(".msg-body")?.before?.(host);
      if (typeof existing.replaceWith === "function") existing.replaceWith(el);
      else {
        const idx = [...container.children].indexOf(existing);
        container.children.splice?.(idx, 1, el);
        el.parentElement = container;
      }
      return el;
    }
  }
  container.append(el);
  return el;
}

// Queued notice: one keyed status line per turn, never an assistant
// message bubble, so it cannot occupy or duplicate the assistant slot.
export function setQueuedStatus(container, turnId, text = "还在跑，你这条已排队，跑完接着回。", createElement = null) {
  if (!container || !turnId) return null;
  let line = [...(container.children || [])].find((node) => node?.dataset?.queueTurnId === String(turnId));
  if (!line) {
    line = createElement ? createElement("div") : document.createElement("div");
    line.className = "queue-status";
    line.dataset.queueTurnId = String(turnId);
    line.setAttribute?.("role", "status");
    container.append(line);
  }
  line.textContent = text;
  if (typeof container.scrollTop === "number" && typeof container.scrollHeight === "number") container.scrollTop = container.scrollHeight;
  return line;
}
export function clearQueuedStatus(container, turnId) {
  if (!container || !turnId) return;
  [...(container.children || [])].find((node) => node?.dataset?.queueTurnId === String(turnId))?.remove?.();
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

// Retry routing (segment 3, no fake retries): a failed chatTurn
// retries only through the server failed-step entry; a plain
// message retries only by really resending its prompt. When neither
// real entry exists the button is not rendered at all.
export function retryActionFor({ role, raw = "", meta = {}, fallbackPrompt = "", hasTurnHandler = false, hasPromptHandler = false } = {}) {
  const failedTurn = role === "assistant" ? meta.failedTurn : null;
  if (failedTurn) return hasTurnHandler ? { kind: "turn", failedTurn } : { kind: "none" };
  const promptText = role === "user" ? raw : (meta.retryText || fallbackPrompt);
  return promptText && hasPromptHandler ? { kind: "prompt", promptText } : { kind: "none" };
}

export function createMessageElement({ role, text, meta = {}, fallbackPrompt = "", onRetry, onRetryTurn, onOpenDiffFile, onOpenFilePath, knownRepos = [], repo = "", prStatuses = {} }) {
  const raw = String(text ?? "");
  const wrap = document.createElement("article");
  wrap.className = "message " + role;
  wrap.dataset.role = role;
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
    // Single render path: live, refresh-replay and reopen all build
    // through createMessageElement, so table enhancement lives here —
    // not only in the live-final enhanceAssistantMessage call (12:53
    // replay showed bare pipe-table markdown).
    enhanceMarkdownTables(body);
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

  const retryAction = retryActionFor({ role, raw, meta, fallbackPrompt, hasTurnHandler: typeof onRetryTurn === "function", hasPromptHandler: typeof onRetry === "function" });
  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  const failedTurn = retryAction.kind === "turn" ? retryAction.failedTurn : null;
  retryBtn.className = failedTurn ? "msg-retry-turn-btn" : "msg-icon-btn";
  retryBtn.title = failedTurn ? "从失败步重试" : "重试";
  retryBtn.setAttribute("aria-label", failedTurn ? "从失败步重试" : "重试");
  if (failedTurn) retryBtn.textContent = "从失败步重试";
  else retryBtn.append(createIcon("refresh", 13));
  retryBtn.addEventListener("click", async () => {
    if (retryAction.kind === "turn") {
      retryBtn.disabled = true;
      try { await onRetryTurn(retryAction.failedTurn); } finally { retryBtn.disabled = false; }
      return;
    }
    if (retryAction.kind === "prompt") onRetry(retryAction.promptText);
  });

  const timeEl = document.createElement("time");
  timeEl.className = "msg-time";
  timeEl.textContent = formatTime(meta.at);
  actions.append(copyBtn, ...(retryAction.kind === "none" ? [] : [retryBtn]), timeEl);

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
  const body = msgEl.querySelector?.(".msg-body");
  // Attachment cards hang below the body (never paste the full document
  // into the message text); re-enhancing the same element must not stack
  // duplicate cards.
  if (Array.isArray(generatedFiles) && generatedFiles.length && !msgEl.querySelector?.(".doc-attach-card")) {
    const cards = generatedFiles.map((f) => createDocAttachmentCard(f));
    if (body?.after) body.after(...cards); else msgEl.append?.(...cards);
  }
  return msgEl;
}