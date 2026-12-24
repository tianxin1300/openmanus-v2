const COPY = {
  zh: {
    github: "GitHub 连接", connected: "已连接", notConnected: "未连接",
    connect: "连接 GitHub", connectHint: "连接 GitHub 后即可读取已授权仓库。",
    connectUnavailable: "GitHub App 尚未完成服务端配置，请联系管理员。",
    connectFailed: "暂时无法启动 GitHub 授权，请稍后重试。",
    account: "GitHub 账户", repositoryCount: "已选仓库：{count}",
    loading: "正在读取连接状态…", loadFailed: "无法读取 GitHub 连接状态，请稍后刷新。",
    close: "关闭", allRepositories: "全部仓库", manageRepositories: "仓库设置", manageRepositoriesHint: "选择允许 OpenManus 访问的 Installation 仓库。",
    openInstallationSettings: "去 GitHub 修改授权仓库", reconnect: "重新连接", save: "保存", saving: "正在保存…",
    saveFailed: "保存仓库选择失败，请重试。", noRepositories: "此 GitHub Installation 当前没有仓库。",
  },
  en: {
    close: "Close", github: "GitHub connection", connected: "Connected", notConnected: "Not connected",
    connect: "Connect GitHub", connectHint: "Connect GitHub to read your selected repositories.",
    connectUnavailable: "GitHub App is not configured on the server yet. Contact an administrator.",
    connectFailed: "Could not start GitHub authorization. Please try again.",
    account: "GitHub account", repositoryCount: "Selected repositories: {count}",
    loading: "Loading connection status…", loadFailed: "Could not load GitHub connection status. Refresh and try again.",
    allRepositories: "All repositories", manageRepositories: "Repository settings", manageRepositoriesHint: "Choose which repositories from this Installation OpenManus may access.",
    openInstallationSettings: "Manage authorized repositories on GitHub", reconnect: "Reconnect", save: "Save", saving: "Saving…",
    saveFailed: "Could not save repository selection. Please try again.", noRepositories: "This GitHub Installation currently has no repositories.",
  }
};
const locale = /^zh(?:-|$)/i.test(globalThis.navigator?.language || "") ? "zh" : "en";
export function t(key, values = {}) {
  const template = COPY[locale][key] || COPY.en[key] || key;
  return template.replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ""));
}
