import { shortModelName, shortRepoName, uniqueRepos } from "./icons.mjs";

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
  const homeModelPicker = document.querySelector("#home-model-picker");
  const homeModelLabel = document.querySelector("#home-model-label");
  const homeModelMenu = document.querySelector("#home-model-menu");

  let configured = { defaultProvider: "", defaultModel: "", providers: [] };
  let selected = { provider: "", model: "" };

  function renderModelLabel(override) {
    const used = override || selected;
    const model = used?.model || configured.defaultModel;
    const shortName = shortModelName(model);
    if (modelLabel) modelLabel.textContent = shortName;
    if (homeModelLabel) homeModelLabel.textContent = shortName;
    if (modelPicker) modelPicker.title = model || "自动";
    if (homeModelPicker) homeModelPicker.title = model || "自动";
  }

  function populateModelMenu(menuEl, pickerEl) {
    if (!menuEl) return;
    menuEl.replaceChildren();
    const providers = Array.isArray(configured.providers) ? configured.providers : [];
    const closeAll = () => {
      for (const m of [modelMenu, homeModelMenu]) if (m) m.hidden = true;
      for (const p of [modelPicker, homeModelPicker]) p?.setAttribute("aria-expanded", "false");
    };
    const autoBtn = document.createElement("button");
    autoBtn.type = "button";
    autoBtn.className = "popover-item" + (!selected.provider ? " active" : "");
    autoBtn.textContent = "自动";
    autoBtn.addEventListener("click", () => {
      selected = { provider: "", model: "" };
      closeAll();
      renderModelLabel();
      renderModelMenus();
      onSelectModel(selected);
    });
    menuEl.append(autoBtn);

    for (const group of providers) {
      const label = document.createElement("div");
      label.className = "popover-section-label";
      label.textContent = group.provider + " · " + group.keyCount;
      menuEl.append(label);
      for (const model of group.models || []) {
        const active = selected.provider === group.provider && selected.model === model;
        const item = document.createElement("button");
        item.type = "button";
        item.className = "popover-item" + (active ? " active" : "");
        item.textContent = shortModelName(model);
        item.title = model;
        item.addEventListener("click", () => {
          selected = { provider: group.provider, model };
          closeAll();
          renderModelLabel();
          renderModelMenus();
          onSelectModel(selected);
        });
        menuEl.append(item);
      }
    }
    if (pickerEl) pickerEl.setAttribute("aria-expanded", String(!menuEl.hidden));
  }

  function renderModelMenus() {
    populateModelMenu(modelMenu, modelPicker);
    populateModelMenu(homeModelMenu, homeModelPicker);
  }

  function renderTopbarRepos() {
    topbarRepoList.replaceChildren();
    for (const r of uniqueRepos(getAllowedRepos())) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "popover-item" + (getRepo() === r ? " active" : "");
      btn.textContent = shortRepoName(r) || r;
      btn.title = r;
      btn.addEventListener("click", () => {
        onSelectRepo(r);
        topbarMenu.hidden = true;
        topbarTitleBtn.setAttribute("aria-expanded", "false");
        renderTopbarRepos();
      });
      topbarRepoList.append(btn);
    }
  }

  modelPicker?.addEventListener("click", () => {
    const open = modelMenu.hidden;
    topbarMenu.hidden = true;
    modelMenu.hidden = !open;
    modelPicker.setAttribute("aria-expanded", String(open));
  });

  homeModelPicker?.addEventListener("click", () => {
    const open = homeModelMenu.hidden;
    homeModelMenu.hidden = !open;
    homeModelPicker.setAttribute("aria-expanded", String(open));
  });

  topbarTitleBtn.addEventListener("click", () => {
    const open = topbarMenu.hidden;
    if (modelMenu) modelMenu.hidden = true;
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
      if (modelMenu) modelMenu.hidden = true;
      if (homeModelMenu) homeModelMenu.hidden = true;
      modelPicker?.setAttribute("aria-expanded", "false");
      homeModelPicker?.setAttribute("aria-expanded", "false");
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
      renderModelMenus();
    },
    renderModelLabel,
    renderTopbarRepos,
    getSelectedModel: () => selected,
  };
}

export function normalizeMode(m) {
  if (m === "direct_approve" || m === "pr_only") return "pr_only";
  if (m === "auto_merge_docs") return "auto_merge_docs";
  return "confirm_each";
}

export function createApprovalMenus({ getMode, getArmed, onSelectMode, approveBtn, pairs }) {
  function sync() {
    const mode = normalizeMode(getMode());
    const title = ({ confirm_each: "每步确认", pr_only: "只批 PR", auto_merge_docs: "自动合并文档类" })[mode] || "审批模式";
    for (const [b, m] of pairs) {
      if (b) { b.dataset.mode = mode; b.title = title; }
      if (m) {
        for (const btn of m.querySelectorAll(".popover-item")) {
          btn.classList.toggle("active", btn.dataset.mode === mode);
        }
      }
    }
    if (!getArmed() && approveBtn) approveBtn.textContent = mode === "pr_only" ? "批准并合并" : "批准此 PR";
  }

  for (const [btn, menu] of pairs) {
    btn?.addEventListener("click", () => {
      if (!menu) return;
      menu.hidden = !menu.hidden;
      btn.setAttribute("aria-expanded", String(!menu.hidden));
    });
    menu?.addEventListener("click", (e) => {
      const item = e.target.closest("[data-mode]");
      if (!item) return;
      menu.hidden = true;
      btn?.setAttribute("aria-expanded", "false");
      onSelectMode(normalizeMode(item.dataset.mode));
    });
  }
  document.addEventListener("click", (e) => {
    if (e.target.closest(".shield-wrap")) return;
    for (const [btn, menu] of pairs) {
      if (menu) menu.hidden = true;
      btn?.setAttribute("aria-expanded", "false");
    }
  });
  return { sync };
}
