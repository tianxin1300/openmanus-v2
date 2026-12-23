export function createMenuControllers({
  getAllowedRepos,
  getRepo,
  onSelectRepo,
  onSelectModel,
  onOpenHistory,
  onClearChat,
}) {
  const topbarMenu = document.querySelector("#topbar-menu");
  const topbarTitleBtn = document.querySelector("#topbar-title-btn");
  const topbarRepoList = document.querySelector("#topbar-repo-list");
  const modelPicker = document.querySelector("#model-picker");
  const modelLabel = document.querySelector("#model-label");
  const modelMenu = document.querySelector("#model-menu");

  let configured = { defaultProvider: "", defaultModel: "", providers: [] };
  let selected = { provider: "", model: "" };

  function renderModelLabel(override) {
    const used = override || selected;
    const provider = used?.model ? used.provider : configured.defaultProvider;
    const model = used?.model || configured.defaultModel;
    const label = model ? (provider ? provider + " · " : "") + model : "自动路由模型";
    modelLabel.textContent = label.length > 26 ? label.slice(0, 25) + "…" : label;
    modelPicker.title = label;
  }

  function renderModelMenu() {
    modelMenu.replaceChildren();
    const providers = Array.isArray(configured.providers) ? configured.providers : [];
    const autoBtn = document.createElement("button");
    autoBtn.type = "button";
    autoBtn.className = "popover-item" + (!selected.provider ? " active" : "");
    autoBtn.textContent = "自动故障转移（默认）";
    autoBtn.addEventListener("click", () => {
      selected = { provider: "", model: "" };
      modelMenu.hidden = true;
      modelPicker.setAttribute("aria-expanded", "false");
      renderModelLabel();
      renderModelMenu();
      onSelectModel(selected);
    });
    modelMenu.append(autoBtn);

    for (const group of providers) {
      const label = document.createElement("div");
      label.className = "popover-section-label";
      label.textContent = group.provider + " (" + group.keyCount + " 钥匙)";
      modelMenu.append(label);
      for (const model of group.models || []) {
        const active = selected.provider === group.provider && selected.model === model;
        const item = document.createElement("button");
        item.type = "button";
        item.className = "popover-item" + (active ? " active" : "");
        item.textContent = model;
        item.addEventListener("click", () => {
          selected = { provider: group.provider, model };
          modelMenu.hidden = true;
          modelPicker.setAttribute("aria-expanded", "false");
          renderModelLabel();
          renderModelMenu();
          onSelectModel(selected);
        });
        modelMenu.append(item);
      }
    }
  }

  function renderTopbarRepos() {
    topbarRepoList.replaceChildren();
    for (const r of getAllowedRepos()) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "popover-item" + (getRepo() === r ? " active" : "");
      btn.textContent = r;
      btn.addEventListener("click", () => {
        onSelectRepo(r);
        topbarMenu.hidden = true;
        topbarTitleBtn.setAttribute("aria-expanded", "false");
        renderTopbarRepos();
      });
      topbarRepoList.append(btn);
    }
  }

  modelPicker.addEventListener("click", () => {
    const open = modelMenu.hidden;
    topbarMenu.hidden = true;
    modelMenu.hidden = !open;
    modelPicker.setAttribute("aria-expanded", String(open));
  });

  topbarTitleBtn.addEventListener("click", () => {
    const open = topbarMenu.hidden;
    modelMenu.hidden = true;
    topbarMenu.hidden = !open;
    topbarTitleBtn.setAttribute("aria-expanded", String(open));
  });

  document.querySelector("#repo").addEventListener("change", (e) => onSelectRepo(e.target.value.trim()));
  document.querySelector("#topbar-history-btn").addEventListener("click", () => {
    topbarMenu.hidden = true;
    onOpenHistory();
  });
  document.querySelector("#topbar-new-btn").addEventListener("click", () => {
    topbarMenu.hidden = true;
    onClearChat();
  });

  document.addEventListener("click", (event) => {
    if (!event.target.closest(".model-wrap")) {
      modelMenu.hidden = true;
      modelPicker.setAttribute("aria-expanded", "false");
    }
    if (!event.target.closest(".topbar-center")) {
      topbarMenu.hidden = true;
      topbarTitleBtn.setAttribute("aria-expanded", "false");
    }
  });

  return {
    setConfiguredProviders(next) {
      if (next) configured = next;
      renderModelLabel();
      renderModelMenu();
    },
    renderModelLabel,
    renderTopbarRepos,
    getSelectedModel: () => selected,
  };
}
