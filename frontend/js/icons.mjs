const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_PATHS = {
  cloud: ["M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z"],
  plug: ["M12 22v-5", "M9 8V2", "M15 8V2", "M18 8v5a6 6 0 0 1-12 0V8z"],
  puzzle: ["M19.4 7.9a1 1 0 0 0 .3.9l1.6 1.5a2.4 2.4 0 0 1 0 3.4l-1.6 1.6a1 1 0 0 1-.9.3c-.5-.1-.8-.5-1-.9a2.5 2.5 0 1 0-3.2 3.2c.4.2.8.5.9 1a1 1 0 0 1-.3.8l-1.6 1.6a2.4 2.4 0 0 1-3.4 0L8.7 19.7a1 1 0 0 0-.9-.3c-.5.1-.8.5-1 1a2.5 2.5 0 1 1-3.2-3.2c.4-.2.9-.6 1-1a1 1 0 0 0-.3-.9L2.7 13.7a2.4 2.4 0 0 1 0-3.4l1.5-1.5a1 1 0 0 1 .9-.3c.5.1.9.5 1.1 1a2.5 2.5 0 1 0 3.2-3.3c-.5-.2-.9-.5-1-1a1 1 0 0 1 .3-.9L10.3 2.7a2.4 2.4 0 0 1 3.4 0l1.6 1.6c.2.2.5.3.8.3.5-.1.9-.5 1-.9a2.5 2.5 0 1 1 3.3 3.2c-.5.2-.9.5-1 1z"],
  markUnread: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h8.5", "M19 4.5a1.5 1.5 0 1 0 0.01 0"],
  remote: ["M5 12.55a11 11 0 0 1 14.08 0", "M1.42 9a16 16 0 0 1 21.16 0", "M8.53 16.11a6 6 0 0 1 6.95 0", "M12 20h.01"],
  file: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z", "M14 2v6h6"],
  folder: ["M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"],
  at: ["M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8", "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z"],
  bolt: ["M13 2L3 14h9l-1 8 10-12h-9l1-8z"],
  diff: ["M12 3v14", "M5 10h14", "M5 21h14"],
  terminal: ["M4 17l6-6-6-6", "M12 19h8"],
  eye: ["M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"],
  history: ["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5", "M12 7v5l3 2"],
  stop: ["M6 6h12v12H6z"],
  trash: ["M3 6h18", "M8 6V4h8v2", "M19 6l-1 14H6L5 6", "M10 11v6", "M14 11v6"],
  clear: ["M21 4H8l-7 8 7 8h13a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z", "M18 9l-6 6", "M12 9l6 6"],
  edit: ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"],
  pin: ["M12 17v5", "M9 3h6l-1 7 3 3H7l3-3-1-7z"],
  dot: ["M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z"],
  archive: ["M21 8v13H3V8", "M1 3h22v5H1z", "M10 12h4"],
  move: ["M17 2l4 4-4 4", "M3 11v-1a4 4 0 0 1 4-4h14", "M7 22l-4-4 4-4", "M21 13v1a4 4 0 0 1-4 4H3"],
  copy: ["M9 9h10v10H9z", "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"],
  refresh: ["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"],
  search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z", "M21 21l-4.35-4.35"],
  settings: ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1z"],
  more: ["M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z", "M12 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2z", "M12 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2z"],
  back: ["M15 18l-6-6 6-6"],
  close: ["M18 6L6 18", "M6 6l12 12"],
  plus: ["M12 5v14", "M5 12h14"],
  download: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "M7 10l5 5 5-5", "M12 15V3"],
  check: ["M20 6L9 17l-5-5"],
  shield: ["M12 3l7 3v6c0 4.5-3 7.7-7 9-4-1.3-7-4.5-7-9V6l7-3z", "M9.5 12.2l1.8 1.8 3.4-3.6"],
  chevronRight: ["M9 18l6-6-6-6"],
  chevronDown: ["M6 9l6 6 6-6"],
  chevronUp: ["M18 15l-6-6-6 6"],
};

export function createIcon(name, size = 16) {
  if (typeof document.createElementNS !== "function") {
    const fallback = document.createElement("span");
    fallback.className = "svg-icon";
    fallback.dataset.icon = name;
    return fallback;
  }
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("svg-icon");
  const paths = ICON_PATHS[name] || ICON_PATHS.file;
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

const EXT_LABELS = {
  mjs: "JS",
  cjs: "JS",
  js: "JS",
  jsx: "JSX",
  ts: "TS",
  tsx: "TSX",
  css: "CSS",
  scss: "CSS",
  html: "HTM",
  htm: "HTM",
  json: "JSON",
  md: "MD",
  yml: "YML",
  yaml: "YML",
  toml: "TOML",
  sh: "SH",
  svg: "SVG",
  txt: "TXT",
  py: "PY",
  sql: "SQL",
};

export function fileTypeLabel(filePath) {
  const clean = String(filePath || "");
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || dot === clean.length - 1) return "TXT";
  const ext = clean.slice(dot + 1).toLowerCase();
  return EXT_LABELS[ext] || ext.slice(0, 4).toUpperCase();
}

export function createFileBadge(filePath) {
  const badge = document.createElement("span");
  badge.className = "file-type-badge";
  const label = fileTypeLabel(filePath);
  badge.textContent = label;
  badge.dataset.type = label.toLowerCase();
  return badge;
}

export function shortModelName(model) {
  const raw = String(model || "").trim();
  if (!raw) return "自动";
  const afterDot = raw.includes("·") ? raw.split("·").pop().trim() : raw;
  const parts = afterDot.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : afterDot;
}

export function shortRepoName(repo) {
  const raw = String(repo || "").trim();
  if (!raw) return "";
  const parts = raw.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : raw;
}

export function uniqueRepos(repos) {
  return [...new Set((Array.isArray(repos) ? repos : []).map((r) => String(r || "").trim()).filter(Boolean))];
}
