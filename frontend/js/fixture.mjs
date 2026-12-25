const SAMPLE_BEFORE = [
  "import { updateTaskRecord } from \"../workflow/task-store.mjs\";",
  "import { auditFor } from \"../audit/index.mjs\";",
  "",
  "export async function restoreTask(env, taskId, userId, repo) {",
  "  const task = await env.store.get(taskId);",
  "  if (!task) return null;",
  "  if (task.userId !== userId || task.repo !== repo) {",
  "    throw new Error(\"task_not_found\");",
  "  }",
  "  const normalized = {",
  "    ...task,",
  "    status: task.status || \"RECEIVED\",",
  "  };",
  "  return normalized;",
  "}",
  "",
  "export function isTerminal(status) {",
  "  return [\"DELIVERED\", \"FAILED\", \"CANCELLED\"].includes(status);",
  "}",
].join("\n");

const SAMPLE_AFTER = [
  "import { updateTaskRecord } from \"../workflow/task-store.mjs\";",
  "import { auditFor } from \"../audit/index.mjs\";",
  "",
  "export async function restoreTask(env, taskId, userId, repo) {",
  "  const task = await env.store.get(taskId);",
  "  if (!task) return null;",
  "  if (task.userId !== userId || task.repo !== repo) {",
  "    throw new Error(\"task_not_found\");",
  "  }",
  "  const normalized = {",
  "    ...task,",
  "    status: task.status || \"RECEIVED\",",
  "    restoredAt: new Date().toISOString(),",
  "  };",
  "  await auditFor(env, normalized).write({ type: \"task.restored\", taskId });",
  "  return normalized;",
  "}",
  "",
  "export function isTerminal(status) {",
  "  return [\"DELIVERED\", \"FAILED\", \"CANCELLED\"].includes(status);",
  "}",
].join("\n");

const SAMPLE_DIFF = [
  {
    status: "modified",
    path: "src/orchestrator/runner.mjs",
    before: SAMPLE_BEFORE,
    after: SAMPLE_AFTER,
  },
  {
    status: "added",
    path: "docs/verify-notes.md",
    before: "",
    after: [
      "# 任务交付与长文预览报告",
      "",
      "> 本文档由任务分支生成，用于验证预览面板直接读取分支版本并安全渲染 Markdown。",
      "",
      "## 一、背景与范围",
      "",
      "当模型输出预计较长（如小说、论文、长报告）或用户明确要求成文时，正文统一写入任务分支下的 Markdown 文件，聊天窗口仅保留摘要与文件入口。",
      "",
      "## 二、关键验证项",
      "",
      "- 分支读取：优先使用任务 `headSha` 或 `branch`，避免回退至 `main`。",
      "- 写入保障：超过单次分片上限时按 UTF-8 字节安全分段追加，失败立即报错，禁止截断。",
      "- 安全渲染：仅允许 `http:` / `https:` 外链，零 `innerHTML` 注入风险。",
      "",
      "### 参考命令",
      "",
      "```bash",
      "npm test && npm run check:lines && npm run scan:secrets",
      "```",
      "",
      "在线说明：[仓库主页](https://github.com/tianxin1300/openmanus-v2)。",
    ].join("\n"),
  },
];

export function createFixtureTask(fixture) {
  const awaiting = fixture !== "running";
  const now = Date.now();
  return {
    task: {
      taskId: "ui-fixture-task-0001",
      repo: "tianxin1300/openmanus-v2",
      instruction: "修复任务恢复时缺失的审计记录",
      status: awaiting ? "AWAITING_APPROVAL" : "EXECUTING",
      prUrl: "https://github.com/tianxin1300/openmanus-v2/pull/25",
      pr: { number: 25, url: "https://github.com/tianxin1300/openmanus-v2/pull/25" },
      headSha: "7e57607477f79b316403163a381a2a12e05184b1",
      ci: awaiting ? { status: "completed", conclusion: "success", headSha: "7e57607477f79b316403163a381a2a12e05184b1", runId: 25, runIds: [25] } : { status: "pending", conclusion: "pending", headSha: "7e57607477f79b316403163a381a2a12e05184b1" },
      branch: "code/task-fixture",
      diff: SAMPLE_DIFF,
      modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
      createdAt: new Date(now - 18000).toISOString(),
      updatedAt: new Date(now).toISOString(),
      steps: [
        { title: "理解需求并生成动态计划", status: "completed", source: "model" },
        { title: "实施代码修改", status: awaiting ? "completed" : "in_progress", source: "model" },
        { title: "运行自动化验证", status: awaiting ? "completed" : "pending", source: "server" },
        { title: "创建交付 PR", status: awaiting ? "completed" : "pending", source: "server" },
        { title: "等待用户审批", status: awaiting ? "in_progress" : "pending", source: "server", id: "server-approval" },
      ],
    },
    diffData: {
      branch: "code/task-fixture",
      headSha: "7e57607477f79b316403163a381a2a12e05184b1",
      diff: SAMPLE_DIFF,
    },
  };
}

export function renderFixtureView({
  fixture,
  setRepo,
  addMessage,
  paint,
  fileViewer,
  contextSheet,
  toolsSheet,
  settingsSheet,
  itemSheet,
  taskPanel,
  showHomeView,
  showChatView,
  setExpanded,
  menus,
  homeView,
  setAllowedRepos,
}) {
  setRepo("tianxin1300/openmanus-v2");
  setAllowedRepos?.(["tianxin1300/openmanus-v2", "tianxin1300/openmanus-gateway"]);
  document.querySelector("#session-state").textContent = "TI";
  document.querySelector("#home-avatar").textContent = "TI";
  menus?.setConfiguredProviders?.({
    defaultProvider: "groq",
    defaultModel: "openai/gpt-oss-120b",
    providers: [{ provider: "groq", keyCount: 2, models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"] }],
  });

  if (fixture === "home" || fixture === "home-menu" || fixture === "home-repo-sheet" || fixture === "home-item-menu" || fixture === "home-delete-confirm") {
    showHomeView({ skipRefresh: true });
    homeView?.setSeedData({
      pluginsCount: 1,
      remoteOnline: true,
      tasks: [
        {
          taskId: "ui-home-001",
          repo: "tianxin1300/openmanus-v2",
          instruction: "修复首页手机端顶栏与下拉菜单布局",
          status: "AWAITING_APPROVAL",
          prNumber: 27,
          updatedAt: new Date(Date.now() - 120000).toISOString(),
        },
        {
          taskId: "ui-home-002",
          repo: "tianxin1300/openmanus-v2",
          instruction: "文件详情面板与标注色标统一",
          status: "DELIVERED",
          mergeSha: "bfa149f2366736395ecb7c300736abacea827200",
          prNumber: 26,
          updatedAt: new Date(Date.now() - 3600000).toISOString(),
        },
      ],
    });
    if (fixture === "home-menu") homeView?.openRepoMenu();
    if (fixture === "home-repo-sheet") {
      homeView?.setComposerRepo("tianxin1300/openmanus-v2");
      homeView?.openComposerRepoSheet();
    }
    if (fixture === "home-delete-confirm") {
      itemSheet?.open({ taskId: "ui-home-002", repo: "tianxin1300/openmanus-v2", instruction: "文件详情面板与标注色标统一", status: "DELIVERED", prNumber: 26 }, { view: "delete" });
    }
    if (fixture === "home-item-menu") {
      itemSheet?.open({
        taskId: "ui-home-001",
        repo: "tianxin1300/openmanus-v2",
        instruction: "修复首页手机端顶栏与下拉菜单布局",
        status: "AWAITING_APPROVAL",
        prNumber: 27,
      });
    }
    return;
  }
  if (fixture === "bg-panel") {
    showChatView();
    const now = Date.now();
    const bgTask = (taskId, status, minsAgo, title) => ({
      taskId, repo: "tianxin1300/openmanus-v2", instruction: title, status,
      createdAt: new Date(now - minsAgo * 60000).toISOString(), updatedAt: new Date(now - 60000).toISOString(),
    });
    const bgTasks = [
      bgTask("ui-bg-running-001", "EXECUTING", 8, "长文第3章写作中（验收夹具）"),
      bgTask("ui-bg-stale-001", "FAILED", 206, "旧僵尸任务已回收（验收夹具）"),
      bgTask("ui-bg-done-001", "DELIVERED", 42, "已完成任务可删除（验收夹具）"),
    ];
    bgTasks[1].error = "failed: stale — 任务长时间无进展，执行进程已失联，已自动回收为失败终态（stale）";
    bgTasks[1].streamWarning = "事件日志持久化异常：僵尸回收后快照已更新";
    globalThis.__bgPanelFixture = { tasks: bgTasks };
    window.__bgPanelFixtureTasks = bgTasks;
    for (const t of bgTasks) taskPanel?.track(t, { focus: t.taskId === bgTasks[0].taskId });
    return;
  }
  if (fixture === "empty-chat") {
    showChatView();
    return;
  }
  if (fixture === "plus-sheet") {
    showChatView();
    contextSheet?.open("main");
    return;
  }
  if (fixture === "tools-sheet") {
    showChatView();
    toolsSheet?.open("main");
    return;
  }
  if (fixture === "tokens") {
    showChatView();
    addMessage("user", "汇报 PR 状态和改动位置");
    addMessage(
      "assistant",
      "仓库 `tianxin1300/openmanus-v2`，分支 `feat/file-viewer-settings-slim-ui`，SHA `ec9c304a`。\n\n" +
        "- 修改文件：`src/orchestrator/runner.mjs`、`frontend/js/markdown.mjs`\n" +
        "- 待审批：PR #24，已合并：PR #23，已关闭：PR #22\n" +
        "- 链接：https://github.com/tianxin1300/openmanus-v2/pull/26\n" +
        "- 验证命令：`npm test`，状态：**全部通过**。",
      {
        modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
        knownRepos: ["tianxin1300/openmanus-v2"],
        repo: "tianxin1300/openmanus-v2",
        prStatuses: { 24: "awaiting", 23: "merged", 22: "closed", 26: "awaiting" },
      }
    );
    return;
  }
  if (fixture === "plain-chat") {
    showChatView();
    addMessage("user", "解释一下 Durable Object 的 SQLite 存储和普通 KV 有什么区别？");
    addMessage("assistant", "Durable Object 提供**强一致性**的单实例状态与内置 SQLite 存储，适合任务状态机与并发控制；KV 则是最终一致的分布式键值读取缓存。", {
      modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
    });
    return;
  }
  if (fixture === "settings") {
    showHomeView();
    const pDot = document.querySelector("#home-plugins-dot");
    const rDot = document.querySelector("#home-remote-dot");
    if (pDot) { pDot.hidden = false; pDot.dataset.state = "online"; }
    if (rDot) { rDot.hidden = false; rDot.dataset.state = "online"; }
    settingsSheet?.setSeedData({
      settings: {
        providerOrder: ["groq", "openrouter", "gemini", "zhipu", "nvidia", "deepseek"],
        defaultProvider: "groq",
        defaultModel: "openai/gpt-oss-120b",
        rotateKeysOn429: true,
        approvalMode: "confirm_each",
        activeRepo: "tianxin1300/openmanus-v2",
        alertIntensity: "normal",
        fontSize: "md",
        showArchived: false,
      },
      providers: {
        defaultProvider: "groq",
        defaultModel: "openai/gpt-oss-120b",
        providers: [
          { provider: "groq", keyCount: 2, models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"] },
          { provider: "openrouter", keyCount: 1, models: ["z-ai/glm-5.3:free"] },
        ],
      },
      keyBindings: [
        { provider: "groq", envName: "GROQ_KEYS", configured: true, keyCount: 2, lengths: [56, 56] },
        { provider: "openrouter", envName: "OPENROUTER_API_KEY", configured: true, keyCount: 1, lengths: [73] },
        { provider: "infra", envName: "CLOUDFLARE_API_TOKEN", configured: true, keyCount: 1, lengths: [53] },
      ],
      runtime: { versionId: "419f5b27-2270-45f4-8e7e-fe641d1eb45c", workerName: "openmanus-v2" },
      plugins: { mcp: { service: "my-github-mcp", connected: true, toolCount: 2 } },
    });
    settingsSheet?.open();
    return;
  }

  if (fixture === "intent-flow") {
    showChatView();
    const now = Date.now();
    const task = {
      taskId: "ui-intent-flow-0001", repo: "tianxin1300/openmanus-v2",
      instruction: "撰写聚合体 V2 任务调度架构论文",
      status: "CANCELLED", branch: "code/longdoc-intent-flow",
      createdAt: new Date(now - 203000).toISOString(), updatedAt: new Date(now).toISOString(),
      diff: [{ path: "docs/聚合体V2任务调度架构.md", status: "modified" }],
      longDocState: {
        path: "docs/聚合体V2任务调度架构.md", writtenToBranch: true, totalChapters: 12,
        currentChapterIndex: 2, completedChapters: [{ index: 0 }, { index: 1 }],
        chaptersEvidence: [{ actualChars: 2400 }, { actualChars: 2600 }],
      },
      steps: [
        { id: "server-branch", title: "创建工作分支", status: "completed", source: "server" },
        { id: "longdoc-chapter-1", title: "第 1 章：背景与问题", status: "completed", source: "longdoc" },
        { id: "longdoc-chapter-2", title: "第 2 章：总体方案", status: "completed", source: "longdoc" },
        { id: "longdoc-chapter-3", title: "第 3 章：失败重试设计", status: "in_progress", source: "longdoc" },
        { id: "server-verification", title: "运行自动化验证", status: "pending", source: "server" },
        { id: "server-pr", title: "创建交付 PR", status: "pending", source: "server" },
        { id: "server-approval", title: "等待用户审批", status: "pending", source: "server" },
      ],
    };
    addMessage("assistant", "【模拟验收画面】以下对话、任务进度和文件状态均为固定测试数据，用于检查界面文案；不是实时 Runner 执行记录。");
    addMessage("user", "撰写聚合体 V2 任务调度架构论文");
    addMessage("assistant", "论文已按章节写入分支文件。现在开始逐章验证，完成一章才计入进度。");
    addMessage("user", "？");
    addMessage("assistant", "你是在问任务为什么还在写作阶段。当前正在写第 3 章，前两章已经落盘；写完本章后会继续下一章。");
    addMessage("user", "什么意思？");
    addMessage("assistant", "这里的“写作阶段”指第 3 章正文尚未完成，不是任务卡没有推进。前两章共约 5000 字，已保存在论文文件中。");
    addMessage("user", "现在做到哪一步了？");
    addMessage("assistant", "已完成 2/12 章，累计约 5000 字；当前正在写第 3 章“失败重试设计”，完成后进入验证并创建 PR。");
    addMessage("user", "补充：下一章加入失败重试测试，并说明超时后如何切换模型。");
    addMessage("assistant", "后续执行要求已更新为：「下一章加入失败重试测试，并说明超时后如何切换模型」。当前步骤「第 3 章：失败重试设计」不会被改写；执行器会在下一次读取任务要求时应用这条补充。");
    addMessage("user", "取消");
    addMessage("assistant", "任务已停止。已完成 3 项；停止时正在「第 3 章：失败重试设计」。已完成 2 章，累计约 5000 字。已写入 docs/聚合体V2任务调度架构.md；文件改动保留在分支「code/longdoc-intent-flow」上，没有自动删除。下一步可从第 3 章继续，或先检查已保留的论文文件。当前任务状态为“已取消”。");
    setExpanded(true);
    paint(task);
    return;
  }

  // awaiting-approval | changed-card | diff | file-diff | file-menu
  showChatView();
  const { task, diffData } = createFixtureTask(fixture);
  addMessage("user", task.instruction);
  addMessage(
    "assistant",
    "已完成代码修改与验证，PR 待审批：\n" + task.prUrl,
    {
      modelUsed: task.modelUsed,
      diff: diffData.diff,
      expandDiffCard: fixture === "changed-card" || fixture === "awaiting-approval",
    }
  );
  setExpanded(fixture === "awaiting-approval");
  paint(task);
  if (fixture === "diff" || fixture === "file-diff") {
    fileViewer?.openReview(diffData, { focusPath: "src/orchestrator/runner.mjs", mode: "diff" });
  } else if (fixture === "partial-delivery") {
    const partialTask = { ...task, status: "PARTIALLY_DELIVERED", auditState: "partial", mergeSha: "c863d812094fbfcc8ef2c87a4712642ce5f6acc5", pr: { ...task.pr, merged: true, mergeSha: "c863d812094fbfcc8ef2c87a4712642ce5f6acc5" }, auditRecovery: { state: "partial", sideEffect: "pr_merge", pendingEvents: [{ type: "task.approved" }, { type: "git.pr.merged" }], error: "audit_do_timeout", attempts: 1, recoverable: true } };
    setExpanded(true); paint(partialTask);
  } else if (fixture === "preview-files") {
    toolsSheet?.open("preview");
  } else if (fixture === "md-preview") {
    fileViewer?.openReview(diffData, { focusPath: "docs/verify-notes.md", mode: "full" });
  } else if (fixture === "file-menu") {
    fileViewer?.openReview(diffData, { focusPath: "src/orchestrator/runner.mjs", mode: "diff", openMenu: true });
  } else if (fixture === "task-plugins") {
    itemSheet?.setSeedPlugins({
      taskId: task.taskId,
      repo: task.repo,
      repository: {
        name: task.repo,
        branch: task.branch,
        isDefaultBranch: false,
        branchHeadSha: task.headSha,
        pr: { number: 25, url: task.prUrl, state: "open", statusLabel: "PR #25 · 待审批 / 开启", merged: false },
      },
      deployment: {
        target: "openmanus-v2",
        latestVersionId: "95671820-c213-4c14-afa2-8b96f9c6acb0",
        latestDeployedAt: new Date(Date.now() - 300000).toISOString(),
        source: "cloudflare_deployments_api",
        deployments: [
          { deploymentId: "91fbe1dd-496c-437d-a082-4abe2d91c6c1", versionId: "95671820-c213-4c14-afa2-8b96f9c6acb0", createdOn: new Date(Date.now() - 300000).toISOString(), source: "wrangler" },
        ],
      },
      mcp: { service: "my-github-mcp", connected: true, toolCount: 2 },
    });
    itemSheet?.open(task, { view: "plugins" });
  }
}
