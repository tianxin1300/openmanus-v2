import { createIcon } from "./icons.mjs";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function bindDragClose(handle, sheet, closeFn) {
  let startY = null;
  handle.addEventListener("pointerdown", (e) => {
    startY = e.clientY;
    handle.setPointerCapture?.(e.pointerId);
  });
  handle.addEventListener("pointermove", (e) => {
    if (startY === null) return;
    sheet.style.transform = "translateY(" + Math.max(0, e.clientY - startY) + "px)";
  });
  handle.addEventListener("pointerup", (e) => {
    if (startY === null) return;
    const dy = e.clientY - startY;
    startY = null;
    if (dy > 44 || Math.abs(dy) < 5) closeFn();
    else sheet.style.transform = "";
  });
  handle.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") closeFn();
  });
}

export function createItemSheet({ api, getAllowedRepos, onChanged, onNotice }) {
  const sheet = document.querySelector("#item-sheet");
  const backdrop = document.querySelector("#sheet-backdrop");
  const handle = document.querySelector("#item-sheet-handle");
  const backBtn = document.querySelector("#item-sheet-back");
  const closeBtn = document.querySelector("#item-sheet-close");
  const titleEl = document.querySelector("#item-sheet-title");
  const body = document.querySelector("#item-sheet-body");

  let activeItem = null;

  function close() {
    sheet.hidden = true;
    backdrop.hidden = true;
    sheet.style.transform = "";
    sheet.setAttribute("aria-hidden", "true");
  }

  function makeActionRow(iconName, label, statusText, onClick) {
    const btn = el("button", "sheet-row");
    btn.type = "button";
    const iconWrap = el("span", "sheet-row-icon");
    iconWrap.append(createIcon(iconName, 16));
    const copy = el("span", "sheet-row-copy");
    copy.append(el("strong", "", label));
    btn.append(iconWrap, copy);
    if (statusText) btn.append(el("span", "row-status-muted", statusText));
    btn.append(el("span", "sheet-row-arrow", "›"));
    btn.addEventListener("click", onClick);
    return btn;
  }

  function renderRename() {
    backBtn.hidden = false;
    titleEl.textContent = "重命名";
    body.replaceChildren();
    const form = el("form", "item-subform");
    const input = el("input", "sheet-search");
    input.value = activeItem.customTitle || activeItem.instruction || "";
    input.placeholder = "名称";
    input.maxLength = 120;
    const saveBtn = el("button", "primary-button", "保存");
    saveBtn.type = "submit";
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      saveBtn.disabled = true;
      try {
        await api.updateTask(activeItem.taskId, activeItem.repo, { customTitle: val });
        close();
        await onChanged();
      } catch (error) {
        onNotice?.("重命名失败：" + error.message);
        saveBtn.disabled = false;
      }
    });
    form.append(input, saveBtn);
    body.append(form);
    setTimeout(() => input.focus(), 50);
  }

  function renderMove(otherRepos) {
    backBtn.hidden = false;
    titleEl.textContent = "移到仓库";
    body.replaceChildren();
    const list = el("div", "sheet-rows");
    for (const r of otherRepos) {
      list.append(makeActionRow("folder", r, "", async () => {
        try {
          await api.moveTask(activeItem.taskId, activeItem.repo, r);
          close();
          await onChanged();
        } catch (error) {
          onNotice?.("移动失败：" + error.message);
        }
      }));
    }
    body.append(list);
  }

  async function renderPlugins() {
    backBtn.hidden = false;
    titleEl.textContent = "插件";
    body.replaceChildren(el("p", "sheet-empty", "加载中…"));
    try {
      const data = await api.plugins();
      const mcp = data?.mcp || { connected: false, tools: [] };
      const selected = new Set(Array.isArray(activeItem.enabledPlugins) ? activeItem.enabledPlugins : []);
      body.replaceChildren();
      const list = el("div", "sheet-sublist");
      for (const tool of mcp.tools || []) {
        const label = el("label", "plugin-check-row");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = selected.has(tool.name);
        cb.addEventListener("change", () => {
          if (cb.checked) selected.add(tool.name);
          else selected.delete(tool.name);
        });
        const copy = el("span", "sheet-row-copy");
        copy.append(el("strong", "", tool.name));
        label.append(cb, copy);
        list.append(label);
      }
      const saveBtn = el("button", "primary-button", "保存");
      saveBtn.type = "button";
      saveBtn.addEventListener("click", async () => {
        saveBtn.disabled = true;
        try {
          await api.updateTask(activeItem.taskId, activeItem.repo, { enabledPlugins: [...selected] });
          close();
          await onChanged();
        } catch (error) {
          onNotice?.("保存失败：" + error.message);
          saveBtn.disabled = false;
        }
      });
      body.append(list, saveBtn);
    } catch (error) {
      body.replaceChildren(el("p", "sheet-empty", "加载失败：" + error.message));
    }
  }

  function renderMain() {
    backBtn.hidden = true;
    const label = activeItem.customTitle || activeItem.instruction || activeItem.taskId;
    titleEl.textContent = label.length > 26 ? label.slice(0, 25) + "…" : label;
    body.replaceChildren();
    const list = el("div", "sheet-rows");
    list.append(makeActionRow("edit", "重命名", "", renderRename));
    list.append(makeActionRow("pin", activeItem.pinned ? "取消置顶" : "置顶", "", async () => {
      await api.updateTask(activeItem.taskId, activeItem.repo, { pinned: !activeItem.pinned });
      close();
      await onChanged();
    }));
    list.append(makeActionRow("dot", activeItem.unread ? "标已读" : "标未读", "", async () => {
      await api.updateTask(activeItem.taskId, activeItem.repo, { unread: !activeItem.unread });
      close();
      await onChanged();
    }));
    list.append(makeActionRow("archive", activeItem.archived ? "取消归档" : "归档", "", async () => {
      await api.updateTask(activeItem.taskId, activeItem.repo, { archived: !activeItem.archived });
      close();
      await onChanged();
    }));
    const otherRepos = getAllowedRepos().filter((r) => r !== activeItem.repo);
    if (otherRepos.length > 0) {
      list.append(makeActionRow("move", "移到仓库", "", () => renderMove(otherRepos)));
    }
    list.append(makeActionRow("copy", "复制", "", async () => {
      const text = activeItem.customTitle || activeItem.instruction || activeItem.taskId;
      navigator?.clipboard?.writeText?.(text).catch(() => {});
      await api.duplicateTask(activeItem.taskId, activeItem.repo);
      close();
      await onChanged();
    }));
    list.append(makeActionRow("plug", "插件", "", renderPlugins));
    body.append(list);
  }

  function open(item) {
    activeItem = item;
    renderMain();
    backdrop.hidden = false;
    sheet.hidden = false;
    sheet.setAttribute("aria-hidden", "false");
  }

  backdrop.addEventListener("click", () => { if (!sheet.hidden) close(); });
  closeBtn.addEventListener("click", close);
  backBtn.addEventListener("click", renderMain);
  bindDragClose(handle, sheet, close);

  return { open, close };
}
