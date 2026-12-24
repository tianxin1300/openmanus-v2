import { createIcon } from "./icons.mjs";
import { splitFilePath } from "./diff-core.mjs";
import { t } from "./i18n.mjs";

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

export async function copyPathWithFallback(text, { nav = globalThis.navigator, doc = globalThis.document } = {}) {
  const value = String(text || "");
  if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
    try {
      await nav.clipboard.writeText(value);
      return { ok: true, method: "clipboard", message: t("fvCopySuccess") };
    } catch {
      /* Fall through to textarea execCommand fallback (iOS Safari / restricted contexts). */
    }
  }
  if (doc?.createElement && doc?.body) {
    try {
      const area = doc.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.top = "-9999px";
      area.style.left = "-9999px";
      doc.body.append(area);
      area.focus?.();
      area.select?.();
      area.setSelectionRange?.(0, value.length);
      const copied = typeof doc.execCommand === "function" && doc.execCommand("copy");
      area.remove?.();
      if (copied) return { ok: true, method: "execCommand", message: t("fvCopySuccess") };
    } catch {
      /* Fall through to visible selectable input fallback. */
    }
  }
  return { ok: false, method: "manual", value, message: t("fvCopyFallbackHint") };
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
  onNotice,
  onCopyFallback,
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
    menuEl.append(makeItem("download", t("fvDownload"), "", () => {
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
    menuEl.append(makeItem("copy", t("fvCopyPath"), "", async () => {
      const result = await copyPathWithFallback(path);
      if (result.ok) onNotice?.(result.message);
      else if (onCopyFallback) onCopyFallback(result.value, result.message);
      else onNotice?.(result.message);
    }));
  }
  menuEl.append(makeItem("search", t("fvSearch"), searchOpen ? t("fvOn") : "", onToggleSearch));
  menuEl.append(makeItem("diff", t("fvIgnoreWhitespace"), ignoreWhitespace ? t("fvOn") : t("fvOff"), onToggleWhitespace));
  menuEl.append(makeItem(collapseAll ? "chevronDown" : "chevronUp", collapseAll ? t("fvExpandAll") : t("fvCollapseAll"), "", onToggleCollapseAll));
}
