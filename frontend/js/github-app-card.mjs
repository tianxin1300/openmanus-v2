function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function row(label, value) {
  const node = el("div", "cfg-row");
  node.append(el("span", "cfg-row-label", label), el("span", "row-status-muted", value || "—"));
  return node;
}

export function createGitHubAppCard({ api }) {
  const card = el("section", "cfg-group connection-card github-app-card");
  let current = null;
  let refreshing = false;

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    card.replaceChildren(el("p", "sheet-empty", "正在向 GitHub 回读 Installation 实时仓库范围…"));
    try {
      current = await api.githubAppStatus();
      render();
    } catch (error) {
      current = { status: "error", error: error.message };
      render();
    } finally {
      refreshing = false;
    }
  }

  function watchForReturn() {
    const refreshOnReturn = () => {
      if (document.visibilityState !== "visible") return;
      window.removeEventListener("focus", refreshOnReturn);
      document.removeEventListener("visibilitychange", refreshOnReturn);
      refresh();
    };
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
  }

  async function connect() {
    const button = card.querySelector("[data-action='connect']");
    if (button) button.disabled = true;
    try {
      const result = await api.startGitHubAppConnection();
      if (!result.authorizeUrl) throw new Error("GitHub OAuth URL missing");
      window.location.assign(result.authorizeUrl);
    } catch (error) {
      current = { status: "error", error: error.message };
      render();
    }
  }

  function openInstallationSettings() {
    if (!current?.installationSettingsUrl) return;
    window.open(current.installationSettingsUrl, "_blank", "noopener,noreferrer");
    watchForReturn();
  }

  async function saveSelection(ids, button) {
    button.disabled = true;
    try {
      await api.updateGitHubAppRepositories(ids);
      await refresh();
    } catch (error) {
      button.disabled = false;
      card.prepend(el("p", "sheet-empty", "仓库选择保存失败：" + error.message));
    }
  }

  async function disconnect() {
    const button = card.querySelector("[data-action='disconnect']");
    if (button) button.disabled = true;
    try {
      const result = await api.disconnectGitHubApp();
      current = { status: "not_connected", appConfigured: true, localOnly: result.scope === "local_v2_binding_only" };
      render();
    } catch (error) {
      current = { status: "error", error: error.message };
      render();
    }
  }

  function render() {
    card.replaceChildren();
    card.append(el("div", "cfg-row", undefined));
    const heading = card.firstChild;
    heading.append(el("strong", "cfg-row-label", "GitHub App 用户授权"));
    const statusLabel = current?.status === "connected" ? "Installation 已验证"
      : current?.status === "not_connected" ? "尚未完成用户授权"
      : current?.status === "needs_setup" ? "缺少服务端 App 配置"
      : current?.status === "error" ? "Installation 验证失败" : "未检测";
    heading.append(el("span", "row-status-muted", statusLabel));

    if (current?.status === "needs_setup") {
      card.append(el("p", "sheet-meta-note", "尚未配置 GitHub App。需要由管理员在 V2 Worker Secrets 中配置：" + (current.missingBindings || []).join("、")));
      const retry = el("button", "secondary-button", "重新检测 GitHub App 配置");
      retry.type = "button";
      retry.addEventListener("click", refresh);
      card.append(retry);
      return;
    }
    if (current?.status === "not_connected") {
      card.append(el("p", "sheet-meta-note", "尚未完成 GitHub App 用户授权。连接后会回读真实 Installation、账号和仓库范围。"));
      const button = el("button", "secondary-button", "连接 GitHub App");
      button.type = "button";
      button.dataset.action = "connect";
      button.addEventListener("click", connect);
      card.append(button);
      return;
    }
    if (current?.status !== "connected") {
      card.append(el("p", "sheet-meta-note", current?.error || "无法验证 GitHub App Installation；仓库访问按拒绝处理。"));
      const retry = el("button", "secondary-button", "重新检测 GitHub Installation");
      retry.type = "button";
      retry.addEventListener("click", refresh);
      card.append(retry);
      return;
    }

    card.append(row("授权账号", current.account?.login || "—"));
    card.append(row("Installation ID", current.installationId || "—"));
    card.append(row("GitHub 实时仓库范围", String((current.repositories || []).length) + " 个"));
    const reselect = el("button", "secondary-button", "重新选择仓库");
    reselect.type = "button";
    reselect.dataset.action = "reselect";
    reselect.addEventListener("click", openInstallationSettings);
    card.append(reselect);
    card.append(el("p", "sheet-meta-note", "点击后在 GitHub Installation 设置页增删仓库；返回本页或切回本页时会自动重新读取 GitHub 实时范围。"));

    const title = el("p", "cfg-section-title", "产品内二次选择（只能选 GitHub 当前授权范围内的仓库）");
    card.append(title);
    const list = el("div", "github-app-repository-list");
    const repositories = current.repositories || [];
    if (!repositories.length) list.append(el("p", "sheet-empty", "GitHub 当前 Installation 没有可访问仓库。"));
    for (const repo of repositories) {
      const label = el("label", "cfg-row github-app-repository");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = Boolean(repo.selected);
      checkbox.addEventListener("change", () => {
        const selected = new Set(current.selectedRepositoryIds || []);
        if (checkbox.checked) selected.add(repo.id);
        else selected.delete(repo.id);
        saveSelection([...selected], checkbox);
      });
      label.append(checkbox, el("span", "cfg-row-label", repo.fullName));
      list.append(label);
    }
    card.append(list);
    const disconnectBtn = el("button", "quiet-button", "解除本产品绑定");
    disconnectBtn.type = "button";
    disconnectBtn.dataset.action = "disconnect";
    disconnectBtn.addEventListener("click", disconnect);
    card.append(disconnectBtn);
    card.append(el("p", "sheet-meta-note", "解除本产品绑定只删除 V2 内的授权记录，不会卸载 GitHub App。要从 GitHub 账户卸载，请在上方 Installation 设置页操作。当前任务链仍使用现有服务端 MCP 凭据，本阶段尚未切换。"));
  }

  refresh();
  return { element: card, refresh };
}
