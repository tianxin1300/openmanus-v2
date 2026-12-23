import { createFileBadge, createIcon } from "./icons.mjs";
import { splitFilePath, summarizeDiffFiles } from "./diff-core.mjs";

export function createChangedFilesCard({ diff, onOpenFile, initiallyExpanded = false }) {
  const summary = summarizeDiffFiles(diff);
  if (!summary.count) return null;

  const root = document.createElement("section");
  root.className = "changed-files-card";
  root.dataset.expanded = initiallyExpanded ? "true" : "false";

  const head = document.createElement("button");
  head.type = "button";
  head.className = "changed-files-head";
  head.setAttribute("aria-expanded", String(Boolean(initiallyExpanded)));

  const left = document.createElement("span");
  left.className = "changed-files-title";
  const countEl = document.createElement("span");
  countEl.textContent = summary.count + " 个文件已更改";
  const addEl = document.createElement("span");
  addEl.className = "stat-add";
  addEl.textContent = "+" + summary.additions;
  const delEl = document.createElement("span");
  delEl.className = "stat-del";
  delEl.textContent = "-" + summary.deletions;
  left.append(countEl, addEl, delEl);

  const chev = document.createElement("span");
  chev.className = "changed-files-chev";
  chev.append(createIcon(initiallyExpanded ? "chevronUp" : "chevronDown", 14));
  head.append(left, chev);

  const list = document.createElement("div");
  list.className = "changed-files-list";
  list.hidden = !initiallyExpanded;

  for (const file of summary.files) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "changed-file-row";
    const { dir, name } = splitFilePath(file.path);

    const badge = createFileBadge(file.path);
    const info = document.createElement("span");
    info.className = "changed-file-info";
    const nameEl = document.createElement("span");
    nameEl.className = "changed-file-name";
    nameEl.textContent = name || file.path || "";
    info.append(nameEl);
    if (dir) {
      const pathEl = document.createElement("span");
      pathEl.className = "changed-file-path";
      pathEl.textContent = dir;
      info.append(pathEl);
    }

    const stats = document.createElement("span");
    stats.className = "changed-file-stats";
    const fa = document.createElement("span");
    fa.className = "stat-add";
    fa.textContent = "+" + (file.additions || 0);
    const fd = document.createElement("span");
    fd.className = "stat-del";
    fd.textContent = "-" + (file.deletions || 0);
    stats.append(fa, fd);

    row.append(badge, info, stats);
    row.addEventListener("click", () => onOpenFile?.(file, summary.files));
    list.append(row);
  }

  head.addEventListener("click", () => {
    const open = list.hidden;
    list.hidden = !open;
    root.dataset.expanded = open ? "true" : "false";
    head.setAttribute("aria-expanded", String(open));
    chev.replaceChildren(createIcon(open ? "chevronUp" : "chevronDown", 14));
  });

  root.append(head, list);
  return root;
}
