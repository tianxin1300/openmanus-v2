export function showDiff(dialog,data) {
  const root=dialog.querySelector("#diff-content"); root.replaceChildren();
  for(const file of data.diff||[]) {
    const section=document.createElement("section"); section.className="diff-file";
    const title=document.createElement("h3"); title.textContent=file.status+": "+file.path;
    const pre=document.createElement("pre");
    for(const line of (file.before||"").split("\n")) { const span=document.createElement("span"); span.className="diff-removed"; span.textContent="- "+line+"\n"; pre.append(span); }
    for(const line of (file.after||"").split("\n")) { const span=document.createElement("span"); span.className="diff-added"; span.textContent="+ "+line+"\n"; pre.append(span); }
    section.append(title,pre); root.append(section);
  }
  dialog.showModal();
}
