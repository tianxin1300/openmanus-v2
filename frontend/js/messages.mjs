import { renderMarkdown } from "./markdown.mjs";
import { createIcon, shortModelName } from "./icons.mjs";
import { createChangedFilesCard } from "./changed-files-card.mjs";

export function formatTime(iso) {
  const d = iso ? new Date(iso) : new Date();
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
    const { model, rotation } = meta.modelUsed;
    const label = (name) => String(name).startsWith("ep-") ? "火山模型（名称未知）" : shortModelName(name);
    mEl.textContent = rotation ? label(rotation.from) + " → " + label(rotation.to) + " · " + rotation.reason : label(model);
    actions.append(mEl);
  }

  wrap.append(actions);
  return wrap;
}
