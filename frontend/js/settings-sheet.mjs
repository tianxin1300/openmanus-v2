export function createSettingsSheet({
  getApprovalMode,
  setApprovalMode,
  getShowArchived,
  setShowArchived,
  onRefreshHome,
}) {
  const sheet = document.querySelector("#settings-sheet");
  const backdrop = document.querySelector("#sheet-backdrop");
  const handle = document.querySelector("#settings-handle");
  const closeBtn = document.querySelector("#settings-close");
  const body = document.querySelector("#settings-body");

  function close() {
    sheet.hidden = true;
    backdrop.hidden = true;
    sheet.style.transform = "";
    sheet.setAttribute("aria-hidden", "true");
  }

  function render() {
    body.replaceChildren();
    const list = document.createElement("div");
    list.className = "sheet-rows";

    const modeRow = document.createElement("label");
    modeRow.className = "plugin-check-row";
    const modeCb = document.createElement("input");
    modeCb.type = "checkbox";
    modeCb.checked = getApprovalMode() === "direct_approve";
    modeCb.addEventListener("change", () => {
      setApprovalMode(modeCb.checked ? "direct_approve" : "confirm_each");
    });
    const modeCopy = document.createElement("span");
    modeCopy.className = "sheet-row-copy";
    const mStrong = document.createElement("strong");
    mStrong.textContent = "直批合并模式";
    const mSmall = document.createElement("small");
    mSmall.textContent = "开启后点击「批准并合并」跳过二次确认步骤";
    modeCopy.append(mStrong, mSmall);
    modeRow.append(modeCb, modeCopy);

    const archRow = document.createElement("label");
    archRow.className = "plugin-check-row";
    const archCb = document.createElement("input");
    archCb.type = "checkbox";
    archCb.checked = getShowArchived();
    archCb.addEventListener("change", () => {
      setShowArchived(archCb.checked);
      onRefreshHome?.();
    });
    const archCopy = document.createElement("span");
    archCopy.className = "sheet-row-copy";
    const aStrong = document.createElement("strong");
    aStrong.textContent = "显示已归档对话";
    const aSmall = document.createElement("small");
    aSmall.textContent = "在项目列表的仓库分组中展开已归档记录";
    archCopy.append(aStrong, aSmall);
    archRow.append(archCb, archCopy);

    list.append(modeRow, archRow);
    body.append(list);
  }

  function open() {
    render();
    backdrop.hidden = false;
    sheet.hidden = false;
    sheet.setAttribute("aria-hidden", "false");
  }

  backdrop.addEventListener("click", () => { if (!sheet.hidden) close(); });
  closeBtn.addEventListener("click", close);
  handle.addEventListener("click", close);

  return { open, close };
}
