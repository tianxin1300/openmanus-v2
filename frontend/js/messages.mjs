import { renderMarkdown } from "./markdown.mjs";

export function formatTime(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function createWelcomeElement() {
  const welcome = document.createElement("div");
  welcome.id = "welcome";
  welcome.className = "welcome";
  const eyebrow = document.createElement("span");
  eyebrow.className = "eyebrow";
  eyebrow.textContent = "OPENMANUS V2 · TOTAL AGENT";
  const h1 = document.createElement("h1");
  h1.textContent = "今天要完成什么？";
  const p = document.createElement("p");
  p.textContent = "提问、附加文件、@ 提及仓库文件，或直接下发开发任务；运行中随时补充纠偏。";
  welcome.append(eyebrow, h1, p);
  return welcome;
}

export function createMessageElement({ role, text, meta = {}, fallbackPrompt = "", onRetry }) {
  const raw = String(text ?? "");
  const wrap = document.createElement("article");
  wrap.className = "message " + role;

  const body = document.createElement("div");
  body.className = "msg-body";
  if (role === "assistant") {
    renderMarkdown(body, raw);
  } else {
    body.textContent = raw;
  }
  wrap.append(body);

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
  copyBtn.textContent = "❐";
  copyBtn.addEventListener("click", () => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(raw).then(() => {
        copyBtn.textContent = "✓";
        setTimeout(() => { copyBtn.textContent = "❐"; }, 1200);
      }).catch(() => {});
    }
  });

  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "msg-icon-btn";
  retryBtn.title = "重试";
  retryBtn.setAttribute("aria-label", "重试");
  retryBtn.textContent = "↻";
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
    mEl.textContent = (meta.modelUsed.provider ? meta.modelUsed.provider + " · " : "") + meta.modelUsed.model;
    actions.append(mEl);
  }

  wrap.append(actions);
  return wrap;
}
