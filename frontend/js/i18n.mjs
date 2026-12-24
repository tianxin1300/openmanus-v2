const COPY = {
  zh: {
    github: "GitHub 仓库授权", connected: "已连接", notConnected: "未连接",
    connect: "连接 GitHub", connectHint: "连接 GitHub 后即可选择 Installation 中的仓库。",
    connectUnavailable: "GitHub App 暂未完成服务端配置，请联系管理员。",
    connectStarting: "正在前往 GitHub…", connectFailed: "暂时无法启动 GitHub 授权，请稍后重试。",
    account: "GitHub 账户", repositoryCount: "仓库数量：{count}",
    loading: "正在读取 GitHub 授权状态…", loadFailed: "无法读取 GitHub 授权状态，请稍后刷新。",
    chooseRepo: "选择仓库", noAuthorizedRepos: "暂无已授权仓库。", connectToChoose: "连接 GitHub 以查看仓库",
    allRepos: "全部仓库", repoAccessFailed: "仓库授权范围更新失败，请稍后重试。",
    repoAccessUpdating: "正在更新仓库授权…", selected: "已授权",
    language: "语言", languageAuto: "跟随浏览器", languageAutoNote: "语言切换暂未开放，当前界面会自动跟随浏览器语言。"
  },
  en: {
    github: "GitHub repository access", connected: "Connected", notConnected: "Not connected",
    connect: "Connect GitHub", connectHint: "Connect GitHub to choose repositories from your Installation.",
    connectUnavailable: "GitHub App is not configured on the server yet. Contact an administrator.",
    connectStarting: "Redirecting to GitHub…", connectFailed: "Could not start GitHub authorization. Please try again.",
    account: "GitHub account", repositoryCount: "Repositories: {count}",
    loading: "Loading GitHub authorization…", loadFailed: "Could not load GitHub authorization. Refresh and try again.",
    chooseRepo: "Choose repository", noAuthorizedRepos: "No authorized repositories.", connectToChoose: "Connect GitHub to view repositories",
    allRepos: "All repositories", repoAccessFailed: "Could not update repository access. Please try again.",
    repoAccessUpdating: "Updating repository access…", selected: "Authorized",
    language: "Language", languageAuto: "Follow browser", languageAutoNote: "Manual language selection is not available yet. The interface follows your browser language."
  }
};
const fixtureMode = typeof globalThis.location?.search === "string" && new URLSearchParams(globalThis.location.search).has("fixture");
const locale = fixtureMode || /^zh(?:-|$)/i.test(globalThis.navigator?.language || "") ? "zh" : "en";
export function applyBrowserLanguage() {
  if (typeof document !== "undefined") document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  return locale;
}
export function t(key, values = {}) {
  const template = COPY[locale][key] || COPY.en[key] || key;
  return template.replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ""));
}
export const browserLocale = locale;
