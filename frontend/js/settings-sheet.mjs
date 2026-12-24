import { createIcon, shortModelName } from "./icons.mjs";

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

function sectionTitle(text) {
  return el("div", "cfg-section-title", text);
}

function makeToggleRow(label, checked, onChange) {
  const row = el("label", "cfg-row cfg-toggle-row");
  row.append(el("span", "cfg-row-label", label));
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.className = "cfg-switch";
  cb.checked = Boolean(checked);
  cb.addEventListener("change", () => onChange(cb.checked));
  row.append(cb);
  return row;
}

export function createSettingsSheet({
  api,
  getSettings,
  applySettings,
  getAllowedRepos,
  getRepo,
  onChangeRepo,
  onRefreshHome,
}) {
  const sheet = document.querySelector("#settings-sheet");
  const backdrop = document.querySelector("#sheet-backdrop");
  const handle = document.querySelector("#settings-handle");
  const closeBtn = document.querySelector("#settings-close");
  const body = document.querySelector("#settings-body");

  let remoteData = { settings: null, keyBindings: [], providers: null, runtime: null, connections: null };
  let deployState = "";
  let savingNote = "";

  function close() {
    sheet.hidden = true;
    backdrop.hidden = true;
    sheet.style.transform = "";
    sheet.setAttribute("aria-hidden", "true");
  }

  async function savePatch(patch) {
    const merged = { ...(getSettings() || {}), ...patch };
    applySettings(merged);
    if (api?.updateSettings) {
      try {
        const res = await api.updateSettings(patch);
        if (res?.settings) {
          remoteData.settings = res.settings;
          if (res.providers) remoteData.providers = res.providers;
          applySettings(res.settings, res.providers);
        }
        savingNote = "已保存";
      } catch (error) {
        savingNote = "保存失败：" + error.message;
      }
    }
    render();
  }

  function render() {
    const s = remoteData.settings || getSettings() || {};
    body.replaceChildren();
    if (savingNote) body.append(el("div", "cfg-note", savingNote));

    // 1. 模型配置
    body.append(sectionTitle("模型"));
    const modelWrap = el("div", "cfg-group");
    const providers = Array.isArray(remoteData.providers?.providers) ? remoteData.providers.providers : [];
    const order = Array.isArray(s.providerOrder) && s.providerOrder.length
      ? s.providerOrder
      : providers.map((p) => p.provider);

    const defRow = el("div", "cfg-row");
    defRow.append(el("span", "cfg-row-label", "默认模型"));
    const modelSel = document.createElement("select");
    modelSel.className = "cfg-select";
    const autoOpt = document.createElement("option");
    autoOpt.value = "";
    autoOpt.textContent = "自动";
    modelSel.append(autoOpt);
    for (const grp of providers) {
      for (const m of grp.models || []) {
        const opt = document.createElement("option");
        opt.value = grp.provider + "::" + m;
        opt.textContent = shortModelName(m) + " (" + grp.provider + ")";
        if (s.defaultProvider === grp.provider && s.defaultModel === m) opt.selected = true;
        modelSel.append(opt);
      }
    }
    modelSel.addEventListener("change", () => {
      if (!modelSel.value) return savePatch({ defaultProvider: "", defaultModel: "" });
      const [p, m] = modelSel.value.split("::");
      savePatch({ defaultProvider: p, defaultModel: m });
    });
    defRow.append(modelSel);
    modelWrap.append(defRow);
    modelWrap.append(makeToggleRow("429 自动换钥匙", s.rotateKeysOn429 !== false, (checked) => savePatch({ rotateKeysOn429: checked })));

    const orderTitle = el("div", "cfg-sublabel", "供应商顺序");
    modelWrap.append(orderTitle);
    const activeProviders = order.slice(0, 6);
    activeProviders.forEach((name, idx) => {
      const prow = el("div", "cfg-row cfg-order-row");
      prow.append(el("span", "cfg-row-label", (idx + 1) + ". " + name));
      const btns = el("span", "cfg-order-btns");
      const up = el("button", "cfg-mini-btn");
      up.type = "button";
      up.disabled = idx === 0;
      up.append(createIcon("chevronUp", 13));
      up.addEventListener("click", () => {
        const next = [...order];
        [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
        savePatch({ providerOrder: next });
      });
      const down = el("button", "cfg-mini-btn");
      down.type = "button";
      down.disabled = idx === activeProviders.length - 1;
      down.append(createIcon("chevronDown", 13));
      down.addEventListener("click", () => {
        const next = [...order];
        [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
        savePatch({ providerOrder: next });
      });
      btns.append(up, down);
      prow.append(btns);
      modelWrap.append(prow);
    });

    const configuredBindings = (remoteData.keyBindings || []).filter((b) => b.configured);
    if (configuredBindings.length) {
      modelWrap.append(el("div", "cfg-sublabel", "钥匙绑定（仅名称与长度）"));
      for (const b of configuredBindings) {
        const krow = el("div", "cfg-row");
        krow.append(el("span", "cfg-mono", b.envName));
        krow.append(el("span", "row-status-muted", b.keyCount + " · " + b.lengths.join(",")));
        modelWrap.append(krow);
      }
    }
    body.append(modelWrap);

    // 2. 审批模式
    body.append(sectionTitle("审批模式"));
    const appWrap = el("div", "cfg-group");
    const modes = [
      ["confirm_each", "每步确认"],
      ["pr_only", "只批 PR"],
      ["auto_merge_docs", "自动合并文档类"],
    ];
    for (const [val, label] of modes) {
      const mrow = el("button", "cfg-row cfg-choice-row" + (s.approvalMode === val || (s.approvalMode === "direct_approve" && val === "pr_only") ? " active" : ""));
      mrow.type = "button";
      mrow.append(el("span", "cfg-row-label", label));
      if (s.approvalMode === val || (s.approvalMode === "direct_approve" && val === "pr_only")) {
        mrow.append(createIcon("check", 15));
      }
      mrow.addEventListener("click", () => savePatch({ approvalMode: val }));
      appWrap.append(mrow);
    }
    body.append(appWrap);

    // 3. 仓库
    body.append(sectionTitle("仓库"));
    const repoWrap = el("div", "cfg-group");
    const repos = getAllowedRepos();
    const activeRepo = s.activeRepo || getRepo();
    for (const r of repos) {
      const rrow = el("button", "cfg-row cfg-choice-row" + (activeRepo === r ? " active" : ""));
      rrow.type = "button";
      rrow.append(el("span", "cfg-row-label", r));
      if (activeRepo === r) rrow.append(createIcon("check", 15));
      rrow.addEventListener("click", () => {
        onChangeRepo?.(r);
        savePatch({ activeRepo: r });
      });
      repoWrap.append(rrow);
    }
    body.append(repoWrap);

    // 4. 部署
    body.append(sectionTitle("部署"));
    const depWrap = el("div", "cfg-group");
    const rt = remoteData.runtime;
    const vRow = el("div", "cfg-row");
    vRow.append(el("span", "cfg-row-label", "当前 Version"));
    vRow.append(el("span", "row-status-muted", rt?.versionId ? rt.versionId.slice(0, 12) : "未知"));
    depWrap.append(vRow);
    const dRow = el("div", "cfg-row");
    dRow.append(el("span", "cfg-row-label", deployState || "手动部署"));
    const deployBtn = el("button", "cfg-action-btn", "部署");
    deployBtn.type = "button";
    deployBtn.addEventListener("click", async () => {
      deployBtn.disabled = true;
      deployState = "部署中…";
      render();
      try {
        const res = await api.manualDeploy(activeRepo);
        if (res?.deployed) {
          deployState = "已部署 " + String(res.versionId || "").slice(0, 8);
          remoteData.runtime = { ...(remoteData.runtime || {}), versionId: res.versionId };
        } else {
          deployState = res?.message || res?.error || "部署失败";
        }
      } catch (error) {
        deployState = error.message;
      }
      render();
    });
    dRow.append(deployBtn);
    depWrap.append(dRow);
    body.append(depWrap);

    // 5. 服务端凭据状态
    body.append(sectionTitle("服务端凭据"));
    const authWrap = el("div", "cfg-group");
    const github = remoteData.connections?.github;
    const cloudflare = remoteData.connections?.cloudflare;
    const statusText = (item) => item?.status === "connected" ? "服务端凭据可用" : item?.status === "needs_setup" ? "未配置服务端凭据" : item?.status === "error" ? "凭据校验失败" : "未检测";
    const githubRow = el("div", "cfg-row");
    githubRow.append(el("span", "cfg-row-label", "GitHub 服务端凭据"));
    githubRow.append(el("span", "row-status-muted", statusText(github)));
    authWrap.append(githubRow);
    authWrap.append(el("p", "sheet-meta-note", "来源：Worker 环境绑定 · " + (github?.bindingName || "MCP_DISPATCH_TOKEN") + "；配置位置：Cloudflare Dashboard → Workers & Pages → openmanus-v2 → Settings → Variables and Secrets。此状态不是 GitHub App 用户授权。"));
    const cfRow = el("div", "cfg-row");
    cfRow.append(el("span", "cfg-row-label", "Cloudflare 服务端凭据"));
    cfRow.append(el("span", "row-status-muted", statusText(cloudflare)));
    authWrap.append(cfRow);
    authWrap.append(el("p", "sheet-meta-note", "来源：Worker 环境绑定 · " + (cloudflare?.bindingName || "CLOUDFLARE_API_TOKEN") + "；配置位置：Cloudflare Dashboard → Workers & Pages → openmanus-v2 → Settings → Variables and Secrets。仅表示部署记录读取探针结果。"));
    const authRefresh = el("button", "secondary-button", "重新检测服务端凭据");
    authRefresh.type = "button";
    authRefresh.addEventListener("click", async () => {
      authRefresh.disabled = true;
      try { remoteData.connections = await api.testConnections(); }
      catch (error) { savingNote = "服务端凭据检测失败：" + error.message; }
      authRefresh.disabled = false;
      render();
    });
    authWrap.append(authRefresh);
    body.append(authWrap);

    // 6. 外观
    body.append(sectionTitle("外观"));
    const uiWrap = el("div", "cfg-group");
    const alertRow = el("div", "cfg-row");
    alertRow.append(el("span", "cfg-row-label", "警示色强度"));
    const alertSeg = el("div", "cfg-seg");
    for (const [val, lbl] of [["soft", "柔"], ["normal", "标准"], ["strong", "强"]]) {
      const b = el("button", "cfg-seg-btn" + ((s.alertIntensity || "normal") === val ? " active" : ""), lbl);
      b.type = "button";
      b.addEventListener("click", () => savePatch({ alertIntensity: val }));
      alertSeg.append(b);
    }
    alertRow.append(alertSeg);
    uiWrap.append(alertRow);

    const fontRow = el("div", "cfg-row");
    fontRow.append(el("span", "cfg-row-label", "字号"));
    const fontSeg = el("div", "cfg-seg");
    for (const [val, lbl] of [["sm", "小"], ["md", "中"], ["lg", "大"]]) {
      const b = el("button", "cfg-seg-btn" + ((s.fontSize || "md") === val ? " active" : ""), lbl);
      b.type = "button";
      b.addEventListener("click", () => savePatch({ fontSize: val }));
      fontSeg.append(b);
    }
    fontRow.append(fontSeg);
    uiWrap.append(fontRow);

    uiWrap.append(makeToggleRow("显示已归档", Boolean(s.showArchived), (checked) => {
      savePatch({ showArchived: checked });
      onRefreshHome?.();
    }));
    body.append(uiWrap);
  }

  async function open() {
    savingNote = "";
    deployState = "";
    render();
    backdrop.hidden = false;
    sheet.hidden = false;
    sheet.setAttribute("aria-hidden", "false");
    try {
      const [sRes, rtRes, cRes] = await Promise.all([
        api.settings().catch(() => null),
        api.runtimeStatus().catch(() => null),
        api.connections().catch(() => null),
      ]);
      if (sRes) {
        remoteData.settings = sRes.settings || remoteData.settings;
        remoteData.keyBindings = Array.isArray(sRes.keyBindings) ? sRes.keyBindings : [];
        remoteData.providers = sRes.providers || remoteData.providers;
        if (sRes.settings) applySettings(sRes.settings, sRes.providers);
      }
      if (rtRes) remoteData.runtime = rtRes;
      if (cRes) remoteData.connections = cRes;
      render();
    } catch {}
  }

  backdrop.addEventListener("click", () => { if (!sheet.hidden) close(); });
  closeBtn.addEventListener("click", close);
  handle.addEventListener("click", close);

  return { open, close, setSeedData(data) { remoteData = { ...remoteData, ...data }; } };
}