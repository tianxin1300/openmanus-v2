const FILE_EXT_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|css|scss|html|htm|json|md|yml|yaml|toml|sh|txt|py|sql|svg|png|jpg|webp|lock)$/i;
const FILE_ROOT_RE = /^(?:src|frontend|tests|scripts|docs|\.github|packages|app|lib|config)\//;
const BRANCH_PREFIX_RE = /^(?:code|feat|fix|work|chore|docs|refactor|hotfix|release|refs\/heads)\/[A-Za-z0-9._\/-]+$/;
const SHA_RE = /^[a-f0-9]{7,40}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PR_NUM_RE = /^PR\s*#(\d+)$/i;
const PR_URL_RE = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i;

export function inferPrStatus(prNum, ctx = {}, surrounding = "") {
  const map = ctx?.prStatuses;
  if (map && typeof map === "object" && map[prNum]) return map[prNum];
  const s = String(surrounding || "").toLowerCase();
  if (/已合并|merged/.test(s)) return "merged";
  if (/已关闭|closed/.test(s)) return "closed";
  if (/等待审批|待审批|awaiting|pending|open/.test(s)) return "awaiting";
  if (ctx?.defaultPrStatus) return ctx.defaultPrStatus;
  return "awaiting";
}

export function classifyBacktickToken(inner, ctx = {}, surrounding = "") {
  const value = String(inner || "").trim();
  if (!value) return { kind: "code", text: inner };
  if (/\s/.test(value)) {
    const prOnly = value.match(PR_NUM_RE);
    if (prOnly) {
      return {
        kind: "pr",
        number: Number(prOnly[1]),
        text: "PR #" + prOnly[1],
        status: inferPrStatus(prOnly[1], ctx, surrounding),
      };
    }
    return { kind: "code", text: inner };
  }
  if (PR_NUM_RE.test(value)) {
    const num = Number(value.match(PR_NUM_RE)[1]);
    return { kind: "pr", number: num, text: "PR #" + num, status: inferPrStatus(num, ctx, surrounding) };
  }
  if ((SHA_RE.test(value) && /[a-f]/.test(value)) || /^[a-f0-9]{40}$/.test(value)) {
    return { kind: "sha", text: value };
  }
  const knownRepos = Array.isArray(ctx?.knownRepos) ? ctx.knownRepos : [];
  if (knownRepos.includes(value)) {
    return { kind: "repo", text: value };
  }
  // Check files with extensions before BRANCH_PREFIX_RE so docs/readme.md opens as a file
  if (FILE_EXT_RE.test(value) && !value.includes("://")) {
    return { kind: "file", path: value, text: value };
  }
  if (BRANCH_PREFIX_RE.test(value)) {
    return { kind: "branch", text: value };
  }
  if (FILE_ROOT_RE.test(value)) {
    return { kind: "file", path: value, text: value };
  }
  if (REPO_SLUG_RE.test(value) && !value.startsWith("./") && !value.startsWith("../")) {
    return { kind: "repo", text: value };
  }
  if (value === "main" && /分支|branch|base|merge|合并/i.test(String(surrounding || ""))) {
    return { kind: "branch", text: value };
  }
  return { kind: "code", text: inner };
}

export function createCopyHandler(value, btn) {
  return () => {
    const done = () => {
      if (!btn) return;
      btn.dataset.copied = "true";
      const prevTitle = btn.title;
      btn.title = "已复制";
      setTimeout(() => {
        delete btn.dataset.copied;
        btn.title = prevTitle;
      }, 1200);
    };
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(String(value || "")).then(done).catch(() => {});
    }
  };
}

export function buildPrDot(status) {
  const dot = document.createElement("span");
  const normalized = ["awaiting", "merged", "closed"].includes(status) ? status : "awaiting";
  dot.className = "pr-status-dot";
  dot.dataset.status = normalized;
  dot.setAttribute("aria-hidden", "true");
  return dot;
}

export function renderClassifiedToken(token, ctx = {}) {
  if (token.kind === "file") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "inline-file";
    btn.textContent = token.text;
    btn.title = token.path;
    btn.addEventListener("click", () => ctx.onOpenFilePath?.(token.path));
    return btn;
  }
  if (token.kind === "repo") {
    const chip = document.createElement("span");
    chip.className = "inline-repo";
    chip.textContent = token.text;
    return chip;
  }
  if (token.kind === "branch" || token.kind === "sha") {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "inline-ref inline-" + token.kind;
    chip.textContent = token.text;
    chip.title = "点击复制";
    chip.addEventListener("click", createCopyHandler(token.text, chip));
    return chip;
  }
  if (token.kind === "pr") {
    const wrap = document.createElement("span");
    wrap.className = "inline-pr-wrap";
    wrap.append(buildPrDot(token.status));
    const url = token.url || (ctx.repo ? "https://github.com/" + ctx.repo + "/pull/" + token.number : "");
    if (url) {
      const a = document.createElement("a");
      a.className = "inline-link inline-pr";
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = token.text;
      wrap.append(a);
    } else {
      const s = document.createElement("span");
      s.className = "inline-link inline-pr";
      s.textContent = token.text;
      wrap.append(s);
    }
    return wrap;
  }
  const code = document.createElement("code");
  code.className = "inline-code";
  code.textContent = token.text;
  return code;
}

export function extractPrUrlInfo(href) {
  const m = String(href || "").match(PR_URL_RE);
  if (!m) return null;
  return { repo: m[1], number: Number(m[2]) };
}
