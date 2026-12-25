import { execSync } from "node:child_process";

/**
 * 输出当前 Git 分支名称。
 * 该脚本在 CI/CD 环境或本地开发时均可使用。
 * 若在 CI 环境（如 GitHub Actions）中运行，优先读取 GITHUB_REF 环境变量；
 * 否则回退到本地 git 命令获取。
 */
export function getCurrentBranch() {
  // GitHub Actions provides GITHUB_REF like "refs/heads/main"
  const githubRef = process.env.GITHUB_REF;
  if (githubRef && githubRef.startsWith("refs/heads/")) {
    return githubRef.replace(/^refs\/heads\//, "");
  }

  // 本地或其他环境使用 git 命令获取当前分支
  try {
    const output = execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf-8" }).trim();
    return output;
  } catch (err) {
    console.error("Unable to determine current branch:", err.message);
    return null;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const branch = getCurrentBranch();
  if (branch) {
    console.log(`Current branch: ${branch}`);
  } else {
    process.exitCode = 1;
  }
}
