export function showDiff(dialog, data) {
  const root = dialog.querySelector("#diff-content");
  const summary = dialog.querySelector("#diff-summary");
  const files = Array.isArray(data?.diff) ? data.diff : [];
  if (summary) summary.textContent = files.length + " 个文件变更";
  root.replaceChildren();
  if (!files.length) {
    const empty = document.createElement("p");
    empty.className = "diff-empty";
    empty.textContent = "暂无可展示的文件变更 Diff。";
    root.append(empty);
    dialog.showModal();
    return;
  }
  for (const file of files) {
    const section = document.createElement("section");
    section.className = "diff-file";
    const title = document.createElement("h3");
    title.textContent = (file.status || "changed") + ": " + (file.path || "");
    const pre = document.createElement("pre");
    if (typeof file.before === "string" && file.before.length > 0) {
      for (const line of file.before.split("\n")) {
        const span = document.createElement("span");
        span.className = "diff-removed";
        span.textContent = "- " + line + "\n";
        pre.append(span);
      }
    }
    if (typeof file.after === "string" && file.after.length > 0) {
      for (const line of file.after.split("\n")) {
        const span = document.createElement("span");
        span.className = "diff-added";
        span.textContent = "+ " + line + "\n";
        pre.append(span);
      }
    }
    section.append(title, pre);
    root.append(section);
  }
  dialog.showModal();
}
