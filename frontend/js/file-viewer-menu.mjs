import { createIcon } from "./icons.mjs";
import { splitFilePath } from "./diff-core.mjs";

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

export function renderFileViewerMenu({
  menuEl,
  menuOpen,
  path,
  fileEntry,
  cachedContent,
  searchOpen,
  ignoreWhitespace,
  collapseAll,
  onClose,
  onToggleSearch,
  onToggleWhitespace,
  onToggleCollapseAll,
}) {
  menuEl.hidden = !menuOpen;
  if (!menuOpen) return;
  menuEl.replaceChildren();

  const makeItem = (iconName, label, statusText, onClick) => {
    const btn = el("button", "fv-menu-item");
    btn.type = "button";
    const left = el("span", "fv-menu-left");
    left.append(createIcon(iconName, 15), el("span", "", label));
    btn.append(left);
    if (statusText) btn.append(el("span", "row-status-muted", statusText));
    btn.addEventListener("click", () => { onClick(); onClose(); });
    return btn;
  };

  if (path) {
    menuEl.append(makeItem("download", "下载文件", "", () => {
      const content = cachedContent || (typeof fileEntry?.after === "string" ? fileEntry.after : fileEntry?.before || "");
      const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = splitFilePath(path).name || "file.txt";
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
    menuEl.append(makeItem("copy", "复制路径", "", () => {
      navigator?.clipboard?.writeText?.(path).catch(() => {});
    }));
  }
  menuEl.append(makeItem("search", "文件内搜索", searchOpen ? "开" : "", onToggleSearch));
  menuEl.append(makeItem("diff", "隐藏空白变化", ignoreWhitespace ? "开" : "关", onToggleWhitespace));
  menuEl.append(makeItem(collapseAll ? "chevronDown" : "chevronUp", collapseAll ? "全部展开" : "全部收起", "", onToggleCollapseAll));
}
