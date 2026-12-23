function copyText(text, btn) {
  const value = String(text || "");
  const done = () => {
    if (!btn) return;
    const prev = btn.textContent;
    btn.textContent = "已复制";
    btn.classList.add("copied");
    setTimeout(() => {
      btn.textContent = prev;
      btn.classList.remove("copied");
    }, 1400);
  };
  if (navigator?.clipboard?.writeText) {
    navigator.clipboard.writeText(value).then(done).catch(() => {});
  }
}

function appendInline(parent, text) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s<>()]+|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > last) parent.append(document.createTextNode(text.slice(last, idx)));
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      const code = document.createElement("code");
      code.className = "inline-code";
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = token.slice(2, -2);
      parent.append(strong);
    } else if (token.startsWith("[")) {
      const mid = token.indexOf("](");
      const label = token.slice(1, mid);
      const href = token.slice(mid + 2, -1);
      const link = document.createElement("a");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = label;
      parent.append(link);
    } else {
      const link = document.createElement("a");
      link.href = token;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = token;
      parent.append(link);
    }
    last = idx + token.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function makeCodeBlock(lang, codeText) {
  const wrap = document.createElement("div");
  wrap.className = "code-card";
  const head = document.createElement("div");
  head.className = "code-card-head";
  const tag = document.createElement("span");
  tag.className = "code-lang";
  tag.textContent = (lang || "text").trim() || "text";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "code-copy-btn";
  btn.textContent = "复制";
  btn.addEventListener("click", () => copyText(codeText, btn));
  head.append(tag, btn);
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = codeText;
  pre.append(code);
  wrap.append(head, pre);
  return wrap;
}

function appendTextBlock(root, block) {
  const lines = block.split("\n");
  let list = null;
  let listTag = "";
  const flushList = () => {
    if (list) {
      root.append(list);
      list = null;
      listTag = "";
    }
  };
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    const p = document.createElement("p");
    appendInline(p, para.join("\n"));
    root.append(p);
    para = [];
  };

  for (const line of lines) {
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      flushPara();
      flushList();
      const h = document.createElement("h" + Math.min(4, heading[1].length + 1));
      h.className = "md-heading";
      appendInline(h, heading[2]);
      root.append(h);
      continue;
    }
    const ul = line.match(/^[-*]\s+(.+)$/);
    if (ul) {
      flushPara();
      if (listTag !== "ul") {
        flushList();
        listTag = "ul";
        list = document.createElement("ul");
        list.className = "md-list";
      }
      const li = document.createElement("li");
      appendInline(li, ul[1]);
      list.append(li);
      continue;
    }
    const ol = line.match(/^\d+\.\s+(.+)$/);
    if (ol) {
      flushPara();
      if (listTag !== "ol") {
        flushList();
        listTag = "ol";
        list = document.createElement("ol");
        list.className = "md-list";
      }
      const li = document.createElement("li");
      appendInline(li, ol[1]);
      list.append(li);
      continue;
    }
    flushList();
    if (!line.trim()) {
      flushPara();
    } else {
      para.push(line);
    }
  }
  flushPara();
  flushList();
}

export function renderMarkdown(root, text) {
  root.replaceChildren();
  const src = String(text ?? "").replace(/\r\n/g, "\n");
  const fenceRe = /```([A-Za-z0-9_.-]*)\n([\s\S]*?)```/g;
  let last = 0;
  for (const match of src.matchAll(fenceRe)) {
    const idx = match.index ?? 0;
    if (idx > last) appendTextBlock(root, src.slice(last, idx));
    root.append(makeCodeBlock(match[1], match[2].replace(/\n$/, "")));
    last = idx + match[0].length;
  }
  if (last < src.length) appendTextBlock(root, src.slice(last));
}
