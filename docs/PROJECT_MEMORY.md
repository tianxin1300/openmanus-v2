# OpenManus V2 项目记忆与审计账本

> 本文件 `docs/PROJECT_MEMORY.md` 是 V2 唯一权威项目记忆文档。项目定位、执行链、安全约束以正文为准；历史实施和旧状态见附录，均不得覆盖当前状态。每次审计追加到“审计记录”，每次合并部署更新“当前状态”。

## 1. 基线与偏离

审计仓库：`tianxin1300/openmanus-v2`。

- 前端目标基线：`056fe8e1f46c93fa95aa7a8f29ede8805f4bd6f2`。
- 当前 main：`2e9a2abf0e9ebf80230f4a096e735e7abaa2b499`。
- 当前 main 相对目标基线：10 个提交。
- 前端实际偏离 5 个文件；`frontend/js/home.mjs` 未改，SHA 为 `d637ff8f310aff1295c72f500c527f40b7dca91b`。

| 文件 | 056fe8e1 基线 SHA | 当前 main SHA | 状态 |
|---|---|---|---|
| `frontend/js/api.mjs` | `673d318a9971427440e1afa7fcac5050f9d5357e` | `c2b9ba83c39ae872f93eafda12dd12e52295beaf` | 修改 |
| `frontend/js/app.mjs` | `c07ff28fbecc839b02fea317fac2c0cf9b918584` | `fcda9f51950ae05c144783832373158f77d16cdf` | 修改 |
| `frontend/js/tools-sheet.mjs` | `e35d282783209ff11012febf00bc3028e38b7e43` | `363a7717316eb5590b2a7691cd5692d55ef318aa` | 修改 |
| `frontend/js/i18n.mjs` | 不存在 | `11926eb9ee91d0d309453c21e4b5968d2147c8e9` | 新增 |
| `frontend/styles/app.css` | `3269611ffe8a76c103008f17a0c60c1f2440132e` | `a28a0b133ff99b7cceb54dd63f2e4f46a5418445` | 修改 |
| `frontend/js/home.mjs` | `d637ff8f310aff1295c72f500c527f40b7dca91b` | `d637ff8f310aff1295c72f500c527f40b7dca91b` | 完全相同，未改 |

明确登记：GitHub 连接卡片、GitHub 仓库设置弹窗、Installation 仓库勾选、去 GitHub 修改授权仓库、重新连接等均为目标版 056fe8e1 之后新增逻辑，目标版原插件面板没有这些控件和事件绑定，**无原版依据**。新增逻辑不得被误记为原版逻辑恢复。

## 2. 审计记录

### 2.1 2026-12-24：GitHub 跳转返回闭环与仓库选择只读审计

- 审计时 main：`2e9a2abf0e9ebf80230f4a096e735e7abaa2b499`。
- 目标前端基线：`056fe8e1f46c93fa95aa7a8f29ede8805f4bd6f2`。
- 范围：前端按钮与事件、GitHub App 三处入口、callback 路径、仓库选择数据链路、gateway 缺失证据与身份关联缺口。
- 结果：只读；未修改代码、未创建 PR、未部署。

#### 2.1.1 按钮与事件绑定对照结论

| 区域 / 控件 | 定义位置 | 原版事件或目标 | 当前 main 实际绑定 | 结论 |
|---|---|---|---|---|
| 左上角仓库选择器 | `index.html`：`#home-repo-btn` | 打开仓库菜单 | `home.mjs`：`renderRepoMenu()` | 一致 |
| 仓库菜单“全部仓库” | 动态生成 | 清除过滤，显示全部 | 清空 `selectedRepoFilter`，重绘项目区和对话区 | 一致 |
| 仓库菜单仓库项 | 动态生成 | 选择仓库 | 设置过滤仓库、更新底部选择标签 | 一致 |
| 右上角搜索 | `#home-search-btn` | 展开搜索框 | 切换 `home-search-wrap` 显示状态并聚焦输入框 | 一致 |
| 右上角设置 | `#home-settings-btn` | 打开设置面板 | 调用 `settingsSheet.open()` | 一致 |
| 右上角刷新 | `#home-refresh-btn` | 刷新首页内容 | `homeView.refresh()`，重新读取任务、插件和 Worker 状态 | 一致，但不刷新 GitHub App 仓库状态 |
| 插件入口 | `#home-plugins-row` | 打开插件面板 | `toolsSheet.open("plugins")` | 一致 |
| 遥控入口 | `#home-remote-row` | 打开遥控面板 | `toolsSheet.open("remote")` | 一致 |
| 项目区仓库标题 | `home.mjs` 动态生成 | 展开/收起项目区 | 切换 `projectsExpanded` 并重绘 | 一致 |
| 项目区仓库项 | `home.mjs` 动态生成 | 进入仓库工作区 | `enterRepoWorkspace()`，更新仓库并刷新首页 | 一致 |
| 项目区新建对话 | 动态生成 | 新建对话 | 显式调用 `onNewChat()`，清空当前会话、进入聊天区并聚焦输入框 | 一致 |
| 对话列表主区域 | 动态生成 | 打开对话 | 调用 `onOpenTask()` | 一致 |
| 对话长按 | 动态生成 | 打开操作菜单 | `pointerdown` 定时后调用 `onOpenItemMenu()` | 一致 |
| 对话更多按钮 | 动态生成 | 打开操作菜单 | 调用 `onOpenItemMenu()` | 一致 |
| 已归档入口 | 动态生成 | 打开归档列表 | 调用 `onOpenArchived()` | 一致 |
| 底部仓库选择 | `#home-repo-pick-btn` | 打开仓库选择弹窗 | `openComposerRepoSheet()` | 一致 |
| 底部仓库弹窗仓库项 | `home.mjs` 动态生成 | 选择本次对话仓库 | 设置 `selectedComposerRepo`，回调提交对话 | 一致 |
| 对话区顶部标题 | `#topbar-title-btn` | 打开仓库/历史菜单 | `menus.mjs` 切换 `topbar-menu` | 一致 |
| 对话区仓库输入 | `#repo` | 切换当前仓库 | `change` 事件调用 `onSelectRepo()` | 一致 |
| 对话区历史 | `#topbar-history-btn` | 打开历史 | 调用 `onOpenHistory()` | 一致 |
| 对话区新对话 | `#topbar-new-btn` | 清空当前对话 | 调用 `onClearChat()` | 一致 |
| 对话区更多 | `#chat-more-btn` | 打开对话操作 | 打开当前线程的 `itemSheet` | 一致 |
| 对话区工具 | `#chat-tools-btn` | 打开工具面板 | `toolsSheet.open("main")` | 一致 |
| 返回首页 | `#nav-back` | 返回首页 | `showHomeView()` | 一致 |
| 聊天模型选择 | `#model-picker` | 打开模型菜单 | `menus.mjs` 动态生成模型项 | 一致 |
| 首页模型选择 | `#home-model-picker` | 打开模型菜单 | 与聊天区共享模型配置和选择逻辑 | 一致 |
| 审批模式 | `#approval-mode-btn` / `#home-approval-mode-btn` | 打开审批模式菜单 | `createApprovalMenus()` 绑定 | 一致 |
| 发送消息 | `#send` / `#home-send` | 提交消息 | `bindComposerInputs()` | 一致 |
| 插件面板关闭 | `#tools-close` | 关闭面板 | `close()` | 一致 |
| 插件面板返回 | `#tools-back` | 返回工具主菜单 | `setView("main")` | 一致 |
| 插件面板搜索 | `#tools-search` | 搜索工具 | 过滤工具主菜单或插件工具列表 | 一致 |

**会话连续性不变量（PR #79）：** `conversationThreadId` 是稳定的 TaskRecord 对话身份；`rootThreadId` 只记录服务端派生的任务谱系，不接受客户端覆盖。工作任务保存 `conversationThreadId`，对话主记录的 `latestTaskId` 指向最新任务。待澄清状态（候选选项、选择索引、待删路径）保存在主记录并跨回合恢复。首页继续发送复用当前线程；只有用户显式点击新建对话或清空对话入口才重置当前线程。

对应代码位置：
- 原版首页按钮结构：`frontend/index.html`（基线 056fe8e1）。
- 当前首页事件绑定：`frontend/js/home.mjs`。
- 当前模型与顶部菜单事件：`frontend/js/menus.mjs`。
- 当前应用入口和事件装配：`frontend/js/app.mjs`。

#### 2.1.2 插件面板内部逐项核对

| 控件 | 原版 056fe8e1 | 当前 main | 结论 |
|---|---|---|---|
| 审查 | 打开当前任务 Diff | `openReview()` / 文件审查器 | 一致 |
| 打开文件 | 读取当前仓库文件树 | `openFiles()` | 一致 |
| 终端 | 查看任务执行日志 | `openTerminal()` | 一致 |
| 预览 | 查看 PR 和线上站点 | `openPreview()` | 一致 |
| MCP 服务状态行 | 显示 `my-github-mcp` 状态 | 显示服务名和工具数 | 一致 |
| MCP 工具列表 | 显示工具名称 | 显示工具名称，无点击事件 | 一致 |
| GitHub 连接卡片 | 不存在 | 显示 GitHub 状态、账户、已选仓库数 | 新增，无原版依据 |
| GitHub 卡片点击 | 不存在 | 点击或键盘 Enter/Space 打开仓库设置弹窗 | 新增，无原版依据 |
| GitHub 未连接时“连接” | 不存在 | 启动 GitHub App 授权 | 新增，无原版依据 |
| 仓库设置弹窗关闭 | 不存在 | `dialog.close()` | 新增，无原版依据 |
| 仓库勾选框 | 不存在 | 修改当前弹窗中的勾选状态 | 新增，无原版依据 |
| “去 GitHub 修改授权仓库” | 不存在 | 新标签页打开 `installationSettingsUrl` | 新增，无原版依据 |
| “重新连接” | 不存在 | 关闭弹窗并启动新授权流程 | 新增，无原版依据 |
| “保存” | 不存在 | PUT 保存勾选 ID，再 GET 刷新状态 | 新增，无原版依据 |

当前 GitHub 卡片和弹窗代码：
- `frontend/js/tools-sheet.mjs`：仓库设置弹窗，约第 278–354 行。
- `frontend/js/tools-sheet.mjs`：插件卡片和连接入口，约第 356–417 行。
- 基准版 `frontend/js/tools-sheet.mjs`：目标版原插件面板约第 278–373 行。

#### 2.1.3 三处关键入口的真实跳转与返回落点

**1. 仓库设置弹窗的打开入口**

当前只有插件面板中的 GitHub 连接卡片提供这个入口。

代码行为：
- `renderPluginsList()` 生成 GitHub 卡片。
- 已连接时给卡片设置 `role="button"` 和 `tabindex="0"`。
- 点击卡片或按 Enter/Space 调用 `openRepositorySettings()`。
- 弹窗读取 `getGitHubApp().repositories`，按每个仓库的 `selected` 字段初始化勾选状态。

当前问题：弹窗是临时动态创建的 `<dialog>`，没有 URL 或可恢复状态。页面离开后，弹窗打开状态不会保留。

**2. “去 GitHub 修改授权仓库”**

当前代码：
- 读取 `github.installationSettingsUrl`。
- 校验 URL 的 origin 必须是 `https://github.com`。
- 创建普通 `<a>` 链接。
- 设置 `target="_blank"`、`rel="noopener noreferrer"`。

跳转目标：

`https://github.com/settings/installations/{installation_id}`

缺少的行为：
- 跳转前没有记录返回意图。
- 没有保存“返回首页并打开仓库设置弹窗”的标志。
- 没有处理 GitHub 的 `setup_action=update` 回调。
- GitHub 返回时，当前 callback 因缺少有效 `state` 拒绝请求。

因此当前落点是 GitHub callback 的纯文本拒绝页，不是 V2 首页。

**3. “重新连接”**

当前代码：
- 先关闭仓库设置弹窗。
- 调用 `onConnectGitHub()`。
- `app.mjs` 中调用 `api.startGitHubAppConnection()`。
- POST `/api/connections/github/app/start`。
- 获得 `authorizeUrl` 后执行 `location.assign(authorizeUrl)`。

服务端生成的授权目标是：

`https://github.com/apps/{slug}/installations/new?...`

正常授权成功后，callback 返回：

`/?github_app=connected`

前端在 `app.mjs` 检查 `github_app=connected`，执行：
1. `refreshGitHubApp()`。
2. 清理 URL 参数。
3. `toolsSheet.open("plugins")`。

最终落点：首页背后的插件面板打开，不是仓库设置弹窗。

所以重新连接即使成功，也没有恢复用户原先正在操作的仓库设置界面。

#### 2.1.4 callback 五条路径的实际行为

当前处理函数：`src/orchestrator/github-app.mjs` 的 `handleGitHubAppCallback()`，定义于第 328 行，函数在第 438 行结束。审计只将该函数体（328–438 行）作为 callback 行为依据，不把后续模块代码归入 callback。

| 路径 | 当前代码执行 | HTTP / Location | 最终页面 |
|---|---|---|---|
| Installation 更新：`setup_action=update` | 没有识别 `setup_action`，按普通 OAuth callback 校验 state；该回调通常不携带本流程 state | 缺少/无效 state 时 `400`，无 Location | GitHub callback 纯文本拒绝页 |
| 正常授权成功 | 消费 state，校验 OAuth，保存 Installation 记录 | 最终 `303` 到 `/?github_app=connected` | V2 首页，插件面板打开；仓库设置弹窗未打开 |
| 用户拒绝：`error=access_denied` 且 state 有效 | 消费 state 后进入拒绝处理 | `403`，无 Location | 纯文本拒绝页 |
| 用户拒绝但没有 state | 在拒绝分支之前就被 state 校验拦截 | `400`，无 Location | 纯文本拒绝页 |
| 授权处理异常 | catch 中写审计，然后返回错误正文 | `502` 或具体错误状态，无 Location | 纯文本错误页 |

这里有一个重要顺序问题：拒绝处理在 state 校验之后。因而“拒绝回调一律返回首页”也没有实现。

**测试覆盖缺口：**

当前 `tests/l1/github-app.test.mjs`：
- 有 `setup_action=install` 的安装流程测试。
- 有正常授权成功回调测试。
- 有新增仓库默认未选中的范围刷新测试。
- 有无效 state 返回 `400` 的测试。
- 没有找到 `setup_action=update` 回调测试。
- 没有找到拒绝回调最终 URL 和弹窗状态测试。

参考：`tests/l1/github-app.test.mjs` 约第 255–277 行的 Installation 范围刷新测试。

本轮是只读代码审计，没有执行新的模拟回调测试，因此以上是代码路径推导，不冒充运行验收结果。

#### 2.1.5 左上角只剩 openmanus-v2：仓库选择数据链路

**1. 配置文件不是连接成功后的仓库列表来源**

`src/index.mjs` 的 `/api/session` 逻辑：
- `appData.status === "connected"`：从 `appData.repositories` 取 `selected=true` 的仓库，作为 `allowedRepos`。
- **任何非 `connected` 状态**（包括 `not_connected`、`error` 等）：对普通用户回退到 `AUTH_ALLOWED_REPOS`；非 user 服务身份则返回空列表。

因此，不能把回退条件简写成“未连接”：状态异常/错误时同样会走 `AUTH_ALLOWED_REPOS` 回退。只有 `connected` 状态才使用 GitHub App 已选仓库列表。

**2. Installation 更新回调**

当前 `handleGitHubAppCallback()`（第 328–438 行）不识别 `setup_action=update`，因此：
- 不刷新 Installation 仓库列表。
- 不更新 `authorizedRepositoryIds`。
- 不会把新授权仓库合并到当前可选列表。
- 也不会触发 V2 前端刷新。

这能确定是一个刷新缺口，但不能据此断言 Durable Object 中原有的 gateway 已选状态被它删除了——当前这个回调在 state 校验处就退出了，没有写入连接记录。

**3. 保存接口是唯一明确的“整组替换”入口**

当前 `PUT /api/connections/github/app/repositories`：

```js
const next = {
  ...live.record,
  selectedRepositoryIds: ids.map(String),
  selectionInitialized: true,
  updatedAt: new Date().toISOString()
};
```

它不是增量添加，而是把请求中的 ID 列表完整替换为新的已选集合。

所以如果弹窗提交时只勾选了 `openmanus-v2`，保存接口就会把已选集合写成只有 v2。

**4. 状态刷新不会主动取消仍然有效的已选仓库**

`refreshLiveConnection()` 的核心逻辑：

```js
const selected = selectionInitialized
  ? (record.selectedRepositoryIds || []).map(String).filter((id) => liveSet.has(id))
  : [...liveIds];
```

含义：
- 已初始化选择：保留原来已选且仍在 Installation 实时范围内的仓库。
- 新授权仓库：默认未选中。
- 已被 GitHub 移除的仓库：从已选集合剔除。
- 如果 gateway 仍在实时范围内且原本已选，单纯刷新不会把它取消。

这与“新增授权仓库默认未勾选”的产品要求是一致的。

**5. 前端最终只展示已选仓库**

当前 `app.mjs` 有两处关键处理：
- 初次加载：`allowedRepos = uniqueRepos(session.allowedRepos)`。
- GitHub 状态刷新：从 `githubApp.repositories` 中筛选 `selected=true`，重新赋值 `allowedRepos`。

`home.mjs` 的项目区用 `getAllowedRepos()` 生成仓库列表；顶部菜单也使用 `getAllowedRepos()`，并额外合并历史任务中的仓库项。

此前将“只剩 v2”直接归因为当前用户已选仓库集合缺少 gateway 或 Installation 授权范围缺少 gateway，证据不足。当前线程索引冒烟是 Service Token 按 query 返回的结果，不是用户 GitHub App 选择状态回读；必须通过当前用户 GitHub App 状态 API/连接记录及 Installation 授权仓库列表分别核实。

**6. 目前能证明什么，不能证明什么**

已由源码证明：
- `AUTH_ALLOWED_REPOS` 只在 `appData.status !== "connected"` 时作为普通用户回退来源；不能据此推断 error 状态下不会回退。
- `setup_action=update` 不会触发刷新。
- PUT 保存接口会整体替换已选仓库 ID。
- 普通状态刷新会保留原已选且仍获授权的仓库。
- 前端只把 `selected=true` 的仓库加入 `allowedRepos`。

当前无法由仓库源码证明：
- 生产 `CONNECTIONS` Durable Object 中实际保存了几个 `selectedRepositoryIds`。
- `openmanus-gateway` 是否仍在 GitHub 当前 Installation 的实时授权范围内。
- 最近一次 PUT 实际提交了哪些仓库 ID。
- gateway 是在历史保存时被取消，还是曾被 GitHub 移出授权范围。

要在“setup 回调、保存接口、状态刷新”三者中认定生产数据究竟在哪一步变成只有 v2，需要读取生产连接记录或对应审计事件。当前源码只能证明 PUT 是整体替换点、状态刷新是交集保留点；没有生产记录证据，不能把其中某一个说成已确认的实际覆盖原因。

#### 2.1.6 身份关联缺口

当前 callback 有一个身份关联缺口：
- `CONNECTIONS` Durable Object 以 `user:{userId}` 为 key。
- 连接记录里保存 `installationId`。
- callback 请求只有 GitHub 提供的 Installation 信息时，没有 `userId`。
- 当前没有发现按 `installationId` 反查用户的索引。
- callback 路由在身份认证之前直接处理，也没有拿到经过认证的用户主体。

所以，单纯把 state 校验改成“有 `setup_action=update` 就跳过”，仍然不知道应该刷新哪个用户的连接记录。

这不是文案或 UI 问题，而是回调处理需要的身份定位问题。不能把 Installation ID 当成用户身份，也不能无条件写入任意用户连接。

#### 2.1.7 前端状态刷新与 OAuth 阶段补充

1. **`app.mjs` 重复状态请求**：页面启动先调用 `api.session()`，并从 `session.githubApp`、`session.allowedRepos` 初始化状态；当 URL 带 `github_app=connected` 时，又调用 `refreshGitHubApp()`，其内部再请求 `api.githubApp()`。因此成功回跳路径会先取 session，再单独取 GitHub App 状态，形成重复状态读取。本项是代码路径审计，不代表已运行网络请求计数。
2. **刷新后当前 repo 未被允许的处理缺口**：`refreshGitHubApp()` 重算 `allowedRepos` 后直接渲染顶部仓库和项目组，没有检查当前 `repo()` 是否仍包含在新的 `allowedRepos` 中，也没有回退到首个允许仓库或清空无效 repo。相比之下，工具面板的 `onGitHubAppUpdated` 回调会检查并调整当前 repo。若刷新移除了当前 repo，`refreshGitHubApp()` 路径可能继续保留不再允许的当前 repo；这是需由实施方处理和测试的前端状态一致性缺口。
3. **PKCE 按阶段区分**：
   - `phase="installation"`：最初生成的 state 用于关联用户和安装流程；安装回调验证 Installation ID 后，服务端生成新的 `codeVerifier`、S256 `code_challenge` 和新的 state，保存为 `phase="oauth"`。
   - `phase="oauth"`：回调必须匹配 `pending.phase`、有效 code 与 Installation ID，并使用保存的 `codeVerifier` 交换 OAuth code；state 消费和 callback URL 校验仍然生效。
   - 因此不能笼统写成“每个 callback 阶段都执行 PKCE”；PKCE challenge/verifier 是 Installation 阶段完成后，为后续 OAuth 授权阶段建立并使用的。

以上均为源码审计结论；没有修改应用代码、没有执行 callback 模拟或生产请求，也不把静态代码判断描述为运行测试结果。

### 2.2 2026-12-24：my-github-mcp 迁入来源、整树回退与重新迁入核查

- 核查仓库：`tianxin1300/openmanus-v2`；本次 main：`92a28cf696a7b8649b1344119df54a9a7dbad501`。
- 源仓库：`tianxin1300/openmanus-gateway`；源 PR #2487，分支 `code/codespaces-list-probe`，Head `7849e7279fc3011bcd52b88f38510155785a2c3a`。PR #2487 当前 OPEN，未合并；其 PR 描述限定为 Codespaces 只读探针，V2 PR #56 迁入测试断言 MCP 工具目录为 55 项。
- V2 迁入 PR #56 已合并：Head `73de7a839713c8782187e324c4f5d6b02784dbfc`，merge SHA `92a28cf696a7b8649b1344119df54a9a7dbad501`。
- PR #56 实际变更 5 个文件：`integrations/my-github-mcp/worker.js`、`integrations/my-github-mcp/wrangler.toml`、`integrations/my-github-mcp/README.md`、`tests/l1/my-github-mcp.test.mjs`、`scripts/check-line-budget.mjs`。最后一项将 `integrations` 加入根项目行数门禁排除目录。
- PR #56 CI Run [51543898930](https://github.com/tianxin1300/openmanus-v2/actions/runs/51543898930)：L1 116 tests / 116 pass / 0 fail；line budget、secret scan、部署脚本语法检查成功；UI screenshots success。credential-preflight、smoke-only-production、deploy skipped，不计为 PASS；该 PR 未部署。
- PR #38 merge `40b7975d755f2ca44485b15bfd894c9a1aff1200` 的历史 L1 Run [51403379643](https://github.com/tianxin1300/openmanus-v2/actions/runs/51403379643) 为 97 tests / 97 pass / 0 fail。旧记录 Version `e8854cf5` 只代表上次迁入时期的历史 Version，不能代表当前生产。
- 整树回退来源：PR #44 merge `056fe8e1f46c93fa95aa7a8f29ede8805f4bd6f2` 的 PR 描述明确说明其目标是将 main tree 恢复到 V29 基线。该 PR main→Head diff 为 36 个路径（26 修改、10 删除）。
- PR #38 merge tree SHA：`5607476805426d0bec98badb7d03dad8cda31b67`；当前 main tree SHA：`8d36f4cb2e5d93672c0c3ad95cf2a57201d43558`。逐文件比较：PR #38 tree 有 107 个 blob，当前 main 有 115 个 blob；PR #38 的 107 个路径在当前 main 中全部存在，缺失 0；当前 main 新增 8 个路径；原路径中有 24 个 blob SHA 变化。
- 因此，按“PR #38 合并树 → 当前 main”比较，没有任何 PR #38 文件被整树回退后遗留为删除状态；逐项删除分类结果：有意删除 0、疑似误冲 0、无法判定 0。
- 24 个仍存在但内容 SHA 变化的文件：`.github/workflows/ci.yml`、`frontend/js/api.mjs`、`frontend/js/app.mjs`、`frontend/js/tools-sheet.mjs`、`frontend/styles/app.css`、`integrations/my-github-mcp/README.md`、`scripts/cloudflare-postdeploy-smoke.mjs`、`src/index.mjs`、`src/orchestrator/deploy.mjs`、`src/orchestrator/entry.mjs`、`src/orchestrator/runner.mjs`、`src/orchestrator/settings.mjs`、`src/orchestrator/tasks.mjs`、`tests/l1/access-auth.test.mjs`、`tests/l1/antigravity-api.test.mjs`、`tests/l1/approve-merge.test.mjs`、`tests/l1/chat-thread-persistence.test.mjs`、`tests/l1/checkpoint-resume.test.mjs`、`tests/l1/conversation-menu.test.mjs`、`tests/l1/provider-resilience.test.mjs`、`tests/l1/semantic-routing-and-settings.test.mjs`、`tests/l1/task-execution-regression.test.mjs`、`tests/l1/v2-e2e-fixes.test.mjs`、`wrangler.toml`。SHA 变化表示后续内容演进，不等于文件删除。
- 8 个当前 main 新增路径：`.github/workflows/cleanup-closed-pr-branch.yml`、`docs/RELEASE-AND-ROLLBACK-POLICY.md`、`frontend/js/i18n.mjs`、`src/orchestrator/github-app.mjs`、`src/workflow/connection-record.mjs`、`tests/helpers/github-app-access-fixture.mjs`、`tests/l1/github-app.test.mjs`、`tests/l1/redirect-policy.test.mjs`。
- PR #44 曾明确删除以下 10 个路径；逐项性质如下（这是 PR #44 自身的回退清单，不将其混同为 PR #38 tree 的缺失清单）：
  1. `frontend/js/github-app-card.mjs` — PR #44 明示的 V29 整树回退删除；当前 main 不存在；不属于 PR #38 tree 的缺失项。
  2. `frontend/styles/github-app-card.css` — PR #44 明示的 V29 整树回退删除；当前 main 不存在；不属于 PR #38 tree 的缺失项。
  3. `integrations/my-github-mcp/README.md` — PR #44 明示删除；PR #56 已重新迁入，当前存在；内容 SHA 已演进。
  4. `integrations/my-github-mcp/worker.js` — PR #44 明示删除；PR #56 已重新迁入，当前存在；与 PR #38 merge tree 的 blob SHA 相同。
  5. `integrations/my-github-mcp/wrangler.toml` — PR #44 明示删除；PR #56 已重新迁入，当前存在；与 PR #38 merge tree 的 blob SHA 相同。
  6. `src/orchestrator/connections.mjs` — PR #44 明示的 V29 整树回退删除；当前 main 不存在；不属于 PR #38 tree 的缺失项。
  7. `src/orchestrator/github-app.mjs` — PR #44 明示删除；后续重新新增，当前 main 存在。
  8. `tests/l1/connections.test.mjs` — PR #44 明示的 V29 整树回退删除；当前 main 不存在；不属于 PR #38 tree 的缺失项。
  9. `tests/l1/github-app.test.mjs` — PR #44 明示删除；后续重新新增，当前 main 存在。
  10. `tests/l1/my-github-mcp.test.mjs` — PR #44 明示删除；PR #56 已重新迁入，当前存在。
- `scripts/check-line-budget.mjs` 在 PR #44 中是修改而非删除：PR #44 撤掉 `integrations` 排除项，PR #56 为独立 Worker 迁入再次加入该排除项。
- 回退结论：PR #44 对上述 10 项均是 PR 描述明确要求的 V29 整树恢复动作，故均分类为“当时有意删除”；其中 MCP 三文件和测试已由 PR #56 重新迁入。PR #38 tree→当前 main 比较没有剩余缺失项，未发现疑似误冲。
- 旧记录修正：97/97 与 Version `e8854cf5` 标注为上次迁入历史；整树回退后源码曾被删除，PR #56 已重新迁入并通过 116/116；当前生产 Version 与冒烟另见第 6 节。

### 2.2 2026-12-24：callback 与前端仓库状态审计纠错补充

- 依据：PR #55 当前记录的基线 main `2e9a2abf0e9ebf80230f4a096e735e7abaa2b499`；只读复核 `src/orchestrator/github-app.mjs`、`src/index.mjs`、`frontend/js/app.mjs`、`frontend/js/tools-sheet.mjs`。
- callback 边界纠正：`handleGitHubAppCallback()` 从 `src/orchestrator/github-app.mjs:328` 开始，在第 `438` 行结束；此前文档写成约 `328–460` 行不准确，现限定为函数真实范围。
- `AUTH_ALLOWED_REPOS` 条件纠正：`/api/session` 仅在 `appData.status === "connected"` 时使用已选 GitHub App 仓库；对普通用户，所有 `status !== "connected"` 状态（包括 `error`）都会回退到 `AUTH_ALLOWED_REPOS`。非 user 服务身份不走该回退。
- 线程索引证据纠正：生产冒烟中的 `repos` 是 Service Token 请求通过 query 参数得到的线程索引范围，不是用户 GitHub App 连接记录或 `selectedRepositoryIds` 的回读；不得据此证明用户已选仓库异常，也不得据此证明 Installation 授权缺失。
- 前端重复请求补充：首次 `/api/session` 已调用 `getGitHubAppStatus()`；若 URL 带 `github_app=connected`，`app.mjs` 又调用 `refreshGitHubApp()` 请求 `/api/connections/github/app`；随后打开插件面板时，`tools-sheet.mjs` 的插件加载流程再次调用 `api.githubApp()`。该成功回跳路径存在重复读取 GitHub App 状态的请求链，当前未做去重。
- 当前仓库失效处理补充：`refreshGitHubApp()` 更新 `allowedRepos` 后只重绘顶部仓库菜单和首页分组，没有像 `onGitHubAppUpdated()` 那样检查当前 `repo()` 是否仍在 `allowedRepos` 中并切换/清空；因此刷新后当前仓库可能残留为不再允许的仓库。此处是前端状态同步缺口，不等同于服务端授权已被修改。
- PKCE 阶段纠正：Installation 阶段 callback 消费 installation state 后生成 `codeVerifier` 与 S256 challenge，并保存新的 `phase: "oauth"` state；随后 OAuth callback 才使用该 verifier 交换 code。state 校验/消费贯穿阶段，PKCE verifier 属于 OAuth 阶段，不应笼统描述为 Installation 初始跳转本身的 PKCE。
- 本次仅修正文档和证据边界；未修改业务代码、测试、CI、Secret 或生产资源，未部署。
### 2.3 2026-12-25：运行中消息、长文流水线、异步部署与文案改造

- 实时基线：GitHub API 回读 main 为 bb8765657601a8acd408bbbc292186a33ede4a62；创建本次工作分支前，开放 PR 列表为空。工作分支 code/runtime-intent-longdoc-unification 直接以该 SHA 为基底。
- 本次用户明确授权 GPT 在一个 PR 内实施以下改造；未授权合并或生产部署。
- 意图分流：增加确定性规则、配置化语义例句与结构化模型兜底；第二层使用本地字符/词元哈希向量和余弦相似度，不调用远程 embedding API；审计记录命中层级、意图、置信度和耗时。该实现是低延迟词元向量近似，不等同于预训练通用语义向量。运行中提问不写入任务消息，纠偏写入后续执行上下文，命令先询问解释或执行，模糊删除先询问目标。当前 Worker 没有通用终端执行器；用户选择执行时明确说明命令未运行，wrangler deploy 引导到应用内统一部署队列，危险命令先说明仓库/分支影响范围。
- 取消反馈：任务取消后回读真实任务状态、已完成步骤、当前步骤、耗时和分支文件；已写入文件默认保留，不自动删除。
- 长文：跳过通用动态规划；按章节逐章生成、逐章落盘和显示真实进度；文件名由标题生成；模型请求单次超时 60 秒并记录心跳；最终文件写入后 30 秒内进入验证，否则失败并说明卡点。
- 异步交付：PR 创建后不等待 CI 完成；由任务记录现有 Durable Object alarm 后台回写 CI 状态。应用内手动部署与 main 自动部署均触发同一 ci.yml 生产部署 Job，共用 deploy-production concurrency 队列；任务卡后台回读部署运行、Version 和来源通道。
- GitHub App 校验：安装仓库列表请求遇到 401 时清除缓存并刷新 Installation Token 后重试一次；错误码保留在审计，用户界面显示中文原因。
- 文案与耗时：模型生成的纯英文步骤名转换为中文任务名；取消、纠偏和部署反馈引用真实状态；未测量的 0ms 耗时不再显示。
- 验收资产：新增三层路由、运行中三类消息、长文单流水线、60 秒心跳/超时、30 秒验证交接、取消文件处置和耗时测试；UI 截图脚本新增桌面/移动端完整对话截图及模板句、英文步骤名、机器码检查。
- 工具通道：本轮 mcp__my_github_mcp 对 V2 仓库的直接查询返回 repository_not_allowlisted；仓库文件操作通过已连接 GitHub Connector 完成。应用运行时仍复用既有 MY_GITHUB_MCP Service Binding 执行手动部署工作流分发，没有重建凭据或修改 allowlist。
- 当前状态：代码已写入临时工作分支；本记录更新时尚未创建 PR、尚未运行 CI。待 PR CI、UI 截图和 500 行门禁完成后补录准确 Head/Run 证据。main 未修改，生产未部署。

## 3. 修复方案（全部待批准，未授权实施）

以下是基于本次审计提出的方案，不是已实施事实。任何一项未获批准前，不得据此修改代码。用户已明确限定：`home.mjs`、`menus.mjs`、服务端存储结构不许动。

### 3.1 setup_action=update 的身份关联与处理

**建议方案：不在 callback 中关联用户、不写连接记录、不建索引。**

- callback 只识别并验证 `setup_action=update` 的回调形态，返回 `302 Location: /?github_app=updated`。
- 此路径不执行 OAuth state 校验，不消费 OAuth state，不读取或写入任何用户连接记录，不刷新 Durable Object，不创建 `installationId → userId` 索引。
- 浏览器回到 V2 后，先经过现有 Cloudflare Access 登录；前端以当前登录身份调用现有 GitHub App 状态接口。由该接口在当前用户上下文中刷新 Installation 实时仓库列表，并保留原已选 ID 与实时授权范围的交集；新增授权仓库默认未选。
- callback 只负责安全的固定站内跳转，身份验证和数据刷新仍由已认证的前端/API 完成。

**拟改文件：**
- `src/orchestrator/github-app.mjs`：识别 update 回调并仅返回固定站内 302；不写连接状态。
- `frontend/js/app.mjs`：识别 `github_app=updated`，在用户会话建立后调用现有状态刷新，再打开仓库设置弹窗。
- `frontend/js/tools-sheet.mjs`：提供显式打开仓库设置弹窗的入口，并将刷新后的仓库列表显示出来。
- `frontend/js/i18n.mjs`：新增中英文更新成功/失败提示。

**原因：** 避免无 state 回调写入任意用户连接；不需要新增持久化索引或改变 Durable Object 数据结构。

**风险与限制：**
- 必须确认 GitHub 的 update 回调确实携带有效的 `setup_action=update` 与 Installation 标识，并且该回调只触发导航，不执行用户态写入。
- callback 的 update 分支不能成为开放重定向；Location 必须固定为站内首页。
- 如果回调来自没有登录的浏览器，首页需要先完成 Access 登录，再刷新当前登录用户的 Installation 状态。
- update 回调只跳转不写记录，意味着仓库实时范围刷新必须由前端登录后的状态 API 触发；刷新失败时必须展示错误，不得误报成功。

### 3.2 成功、拒绝、失败 callback 的落点

**建议落点：**
- Installation update：`302 /?github_app=updated`。
- OAuth 成功：`302 /?github_app=connected`。
- 用户拒绝、state 校验失败、GitHub API 错误及内部异常：`302 /?github_app=error`。

所有 callback 分支均不返回纯文本页面。正常 OAuth 成功仍然必须验证并消费原有 state；只有 `setup_action=update` 分支按上述规则不走 OAuth state 校验。拒绝分支必须避免因 state 缺失而落入纯文本 400。

**拟改文件：**
- `src/orchestrator/github-app.mjs`：统一 callback 分支结果为固定站内 302；保留成功 OAuth state 校验；拒绝与失败转为错误状态跳转。
- `frontend/js/app.mjs`：读取 query 状态，等待登录会话就绪后刷新 GitHub App 状态并恢复设置弹窗。
- `frontend/js/i18n.mjs`：提供连接成功、Installation 更新、用户拒绝、回调失败等中英文提示。
- `frontend/js/tools-sheet.mjs`：在仓库设置弹窗中显示状态提示。

**风险：**
- 必须防止错误状态 URL 被伪造后显示“授权失败”以外的误导信息；提示只能表达回调状态，实际连接状态以认证后的 API 回读为准。
- callback 的所有异常路径也必须在安全审计失败时保持 fail-closed；不能为了 302 而吞掉必须记录的审计故障。
- 不能把未经验证的 query 参数拼进 Location。

### 3.3 弹窗状态恢复与两个跳转入口

**建议统一返回落点：** 首页加载后自动打开仓库设置弹窗，而不是只打开插件面板。

- “去 GitHub 修改授权仓库”：跳转前记录返回意图；建议改为同标签页导航，使浏览器返回 callback 后仍处于同一导航上下文；回调状态参数决定打开仓库设置弹窗。
- “重新连接”：跳转前记录返回意图；OAuth 成功、拒绝或失败后回首页并恢复仓库设置弹窗。
- 前端恢复流程：读取 callback 状态 → 等待认证会话 → 刷新 GitHub App 状态 → 打开仓库设置弹窗 → 展示中英文状态提示 → 清理一次性状态参数/返回意图。
- 弹窗恢复不能依赖旧 DOM 节点；必须在首页和插件面板模块初始化完成后重新创建弹窗。
- 设置弹窗内 Installation 仓库列表按已选优先排序；新授权但未选的仓库排在后面，且默认不勾选。

**拟改文件：**
- `frontend/js/tools-sheet.mjs`：弹窗打开入口、列表排序、状态提示的展示接口。
- `frontend/js/app.mjs`：两个跳转前的返回意图记录、回调参数识别、认证后刷新、弹窗恢复与一次性状态清理。
- `frontend/js/i18n.mjs`：恢复提示及状态提示双语文案。
- `src/orchestrator/github-app.mjs`：callback 返回状态 URL。

**不改文件：** `frontend/js/home.mjs`、`frontend/js/menus.mjs`。

**风险：**
- “去 GitHub 修改授权仓库”当前使用新标签页；若继续使用 `target=_blank` 且 `noopener`，原页面的 sessionStorage 意图不能可靠地传给新标签页。建议同标签页导航，或另行设计不依赖跨标签 sessionStorage 的回跳机制；未经批准不得擅自改变用户体验。
- 重新连接的 OAuth 流程必须保持原有 state/PKCE 安全校验，不得以恢复弹窗为由放宽。
- 认证会话尚未建立时不能提前调用用户连接状态 API。

### 3.4 gateway 缺失核实与恢复验收

**建议不猜测原因，不自动勾选或写入生产选择。**

按以下只读证据链核实：
1. 读取当前用户的 GitHub App 状态 API，记录 Installation 返回的全部仓库全名、ID、selected 标志及读取时间。
2. 核对 `openmanus-gateway` 是否存在于该 Installation 实时授权仓库列表。
3. 读取当前用户连接记录或受控审计事件，确认 `selectedRepositoryIds` 当前值；不输出凭据。
4. 核对最近一次 `PUT /api/connections/github/app/repositories` 的审计事件及提交 ID 集合（若审计未记录请求内容，则明确证据缺失，不推断）。
5. 核对状态刷新事件前后的已选 ID 集合；区分保存整体替换与实时范围交集过滤。
6. 修复部署后，由用户在仓库设置弹窗重新勾选 `openmanus-gateway` 和 `openmanus-v2`，点击保存。
7. 回读状态 API，确认两个仓库均为 selected；验证左上角选择器和项目区同时出现“全部仓库”、`openmanus-gateway`、`openmanus-v2`；线程索引 `repos` 必须包含两个仓库。

**拟改文件：**
- 本节建议的跳转闭环文件：`src/orchestrator/github-app.mjs`、`frontend/js/app.mjs`、`frontend/js/tools-sheet.mjs`、`frontend/js/i18n.mjs`。
- 若只读核验发现服务端现有状态 API 无法提供必要的当前用户数据，则先报告证据缺口并重新提方案；本方案不授权修改 `src/workflow/connection-record.mjs`、Durable Object schema 或 `home.mjs`。

**风险：**
- Installation 未授权 gateway 时，用户必须先在 GitHub Installation 设置中授权；不能由 V2 自行伪造授权。
- 重新勾选是用户明确动作；不得自动把 gateway 加进已选 ID。
- 生产连接记录和审计读取属于敏感用户数据，必须按当前登录用户权限执行，日志不得输出 token 或 Secret。

### 3.5 文件范围与批准状态

建议代码范围仅为：
- `src/orchestrator/github-app.mjs`
- `frontend/js/app.mjs`
- `frontend/js/tools-sheet.mjs`
- `frontend/js/i18n.mjs`

明确禁止：
- `frontend/js/home.mjs`
- `frontend/js/menus.mjs`
- 服务端存储结构、Durable Object schema、连接记录索引
- 与本闭环无关的其他功能、依赖和重构

**[待批准]** 本节方案仅供用户审阅。未得到明确批准前，不得开始代码修改。任何实现如需偏离本节，必须先停工、更新本文件并取得批准。

## 4. 执行铁律

1. 每次开工前必须先读取本文件，并向用户复述当前状态、最近审计结论和待办；读不到本文档，不许动手。
2. 每次审计和方案必须先写进本文档，批准后才实施；实施偏离方案时先停下改文档，重新取得批准。
3. 每次审计必须追加到本文档“审计记录”节，写日期、当时 main SHA、审计结论和已定方案；不得覆盖旧记录。
4. 方案变更先改文档并取得批准后再改代码；不许口头改方案或把讨论当授权。
5. 一个 PR 一个区域；文档 PR 不混入代码，CI 门禁 PR 不混入业务修复。
6. 文案走 i18n 中英文双语表，不在业务代码中散落硬编码文案。
7. 合并必须锁定 PR Head SHA；合并前核对 Head 未变、CI 全绿，Head 变化或 CI 非绿立即停止。
8. 合并与生产部署分别受明确授权控制；未获批准不得合并、部署或修改生产配置。
9. 部署报告必须附上一版生产 Version、准确回滚命令、冒烟逐项结果；SKIPPED、BLOCKED、NOT_RUN 不算 PASS。
10. 生产冒烟失败必须按已批准策略自动回滚并报告回滚结果；不得跳过失败项后宣称成功。
11. 不得把模拟数据或静态截图冒充真实生产验证；不得把代码推导冒充生产记录证据。
12. 每次合并部署后更新本文档“当前状态”节，保留上版 Version、当前 Version、部署 Run、冒烟和回滚信息。
13. 本项目只维护一条正式实现；替代旧逻辑时删除旧实现，不得叠加第二套链路或兼容层。
14. `home.mjs`、`menus.mjs`、存储结构在本次 GitHub 返回闭环方案中保持不动，除非用户另行批准并先更新本文档。
15. 分工：谷歌负责正事实施，包括代码开发、代码迁移和部署；GPT 负责审计、盘点、文档、对照表等审查与事务性工作。
16. 实施类 PR 默认派给谷歌执行；GPT 不因提出方案、发现缺陷或编写审计意见而自动取得实施权限。
17. GPT 提出的方案未经用户明确批准不得实施；用户批准方案不自动等于批准合并、部署、Secret 修改或破坏性操作，这些授权仍分别取得。
18. GPT 在本项目默认承担只读审计和文档类工作；实施类工作应整理证据与实施要求并交由谷歌，除非用户另行明确指定执行者和范围。

### 4.1 设计要求（多用户演进与单用户债务登记）

1. 以后公开发布多用户，当前单用户，结构不许定死：授权记录、仓库选择、设置按用户 ID 分键，不许全局单份，不许写死账号名、Installation ID、仓库名。
2. GitHub App 凭据全站共用服务端配置，App ID、slug、回调地址走配置不写死逻辑。
3. 身份层留接口：现 Access 邮箱为唯一用户，用户身份走统一解析函数，以后换注册登录只改这一处。
4. 任务执行取授权按任务所属用户解析，不许默认用站长 Installation。
5. 以后每个 PR 描述单列一节：仍存在的单用户假设、公开时要改什么。债记明处。

## 5. 待办队列

### 5.1 GitHub 跳转闭环修复

- 边界：按第 3 节待批准方案；仅限 `src/orchestrator/github-app.mjs`、`frontend/js/app.mjs`、`frontend/js/tools-sheet.mjs`、`frontend/js/i18n.mjs`。不改 `home.mjs`、`menus.mjs`、存储结构。
- 验收：
  - 模拟 `setup_action=update`：callback 最终 302 到 `/?github_app=updated`，不写连接记录；前端以登录身份刷新并打开仓库设置弹窗。
  - OAuth 成功：最终 302 到首页 connected 状态；登录后刷新并打开仓库设置弹窗。
  - 拒绝/失败：最终 302 到首页 error 状态；登录后打开弹窗并显示双语错误提示。
  - 三条路径逐条报告最终落点 URL、登录状态、刷新结果和弹窗是否打开，不许只报状态码。
  - 已选仓库排在列表前面，新授权仓库默认未勾选。
  - 所有回调不返回纯文本；每个阶段均验证并消费对应 state。PKCE 只用于 Installation 阶段之后的 OAuth 授权阶段：Installation callback 生成 `codeVerifier` 与 S256 challenge，并为 `phase: "oauth"` 保存新的 state；OAuth callback 再用该阶段保存的 verifier 交换 authorization code。不能把 PKCE 描述成 Installation 初始跳转阶段就已完成。
  - gateway 由用户重新勾选后，选择器、项目区和线程索引均包含两个仓库。
- 状态：待批准、未实施。

### 5.2 CI 门禁

- 边界：独立 PR；只改 `docs/PROJECT_MEMORY.md`、CI/workflow、门禁脚本、基线/白名单清单和必要测试，不夹带 `frontend/` 与 `src/` 业务代码。
- 已接入门禁：
  1. 前端基线冻结（`.github/frontend-baseline-056fe8e1.json`）：`056fe8e1` 的 23 个 `frontend/` 文件逐文件 SHA-256；白名单仅 `api.mjs`、`app.mjs`、`tools-sheet.mjs`、`i18n.mjs`、`app.css`，白名单外改动必败，白名单内再改须在 PR 批准清单声明。
  2. PR 文件清单门禁：解析 PR 描述 `<!-- APPROVED_FILES_START -->` … `<!-- APPROVED_FILES_END -->` 固定区块，实际 diff 超出或缺区块必败。
  3. 前端改动量门禁：已有前端文件 `additions > deletions * 2 && additions > 50` 必败并报告精确增删数；本 PR 新增的前端文件（`git diff --diff-filter=A`）豁免此条，仍受冻结白名单、PR 文件清单与单文件 500 行上限约束。理由：门禁防的是往老文件里堆代码，不是禁止新模块。
  4. UI 截图对版门禁（`scripts/compare-ui-baseline.mjs`）：同 Runner 临时检出 `056fe8e1` 与当前 HEAD 渲染首页 428/390 视口，断言非空线程行并做像素差异对比，超阈值必败。
  5. `src/` 硬编码门禁（`.github/src-hardcode-allowlist.json`）：扫描 `src/` 中写死的账号名、回调域名、Worker/仓库名、CF Account ID、Installation ID 等长数字；仅放行逐项登记原因与公开化改造去向的 11 处存量项，其中 `src/tools/github.mjs:56` 账号名正则写死与 `src/orchestrator/github-app.mjs:11` 回调地址写死标为 `single_user_debt`（非永久放行，排队改造）。
- 验收：两个负向测试分支（故意改白名单外前端文件、故意在 `src/` 写死仓库名）从本 PR 分支切出并验证被真实 CI 拦截后关 PR 删分支留证；主 PR CI 全绿后停等合并批准。
- 状态：实施中（待验收与批准合并）。

### 5.3 垃圾版本清理

- 边界：只做生产 Worker/Pages 版本和部署记录盘点；不删除仍可回滚的版本、不清理活动生产版本、不做破坏性删除，除非另获明确批准。
- 验收：列出版本 ID、创建时间、来源 SHA/分支、流量状态、回滚依赖；识别重复或无用版本；先提交只读清单，删除动作单独批准。
- 状态：排队，未实施。

### 5.4 callback 配置化

- 边界：只审查 GitHub App callback URL 的代码、Wrangler/环境配置与部署配置；不得修改 Secret、GitHub App 控制台配置或生产 URL，除非另获批准。
- 验收：开发/预览/生产环境 callback 来源明确；配置缺失 fail-closed；OAuth redirect_uri 与 GitHub App 注册值一致；测试覆盖不同环境且不泄露凭据。
- 状态：排队，未实施。

### 5.5 my-github-mcp 工具能力核实（55 项基线实测已完成；第 56 项在本 PR 新增）

- 本次审计基线：V2 main `6e08bd6aa8a57824794dc2ef03411105264e18ba`；Worker 源文件 `integrations/my-github-mcp/worker.js`。
- 55 项工具完整清单（本次新增前）：
  1. `dispatch_workflow`
  2. `get_task_status`
  3. `get_file`
  4. `update_file`
  5. `create_file`
  6. `delete_file`
  7. `patch_file`
  8. `get_repo`
  9. `list_repos`
  10. `search_code`
  11. `search_repos`
  12. `list_directory`
  13. `list_branches`
  14. `get_branch`
  15. `create_branch`
  16. `delete_branch`
  17. `get_branch_protection`
  18. `get_ref`
  19. `update_ref`
  20. `get_tree`
  21. `create_blob`
  22. `create_tree`
  23. `create_commit`
  24. `get_commit`
  25. `list_commits`
  26. `compare_commits`
  27. `list_prs`
  28. `get_pr`
  29. `create_pr`
  30. `update_pr`
  31. `close_pr`
  32. `merge_pr`
  33. `list_pr_files`
  34. `list_pr_reviews`
  35. `create_pr_review`
  36. `add_pr_comment`
  37. `list_issues`
  38. `get_issue`
  39. `create_issue`
  40. `update_issue`
  41. `close_issue`
  42. `add_issue_comment`
  43. `list_workflows`
  44. `list_runs`
  45. `get_run`
  46. `list_run_jobs`
  47. `get_job_logs`
  48. `cancel_run`
  49. `rerun_run`
  50. `list_releases`
  51. `get_release`
  52. `list_tags`
  53. `get_rate_limit`
  54. `get_token_permissions`
  55. `codespaces_list`
- 实测结论：
  - 工具目录：通过当前会话实际枚举 `mcp__my_github_mcp__` 工具，得到 55 项；上列名称为完整清单。
  - 大文件行范围读取：旧 `get_file` 参数 schema 仅有 `repo`、`path`、可选 `branch`。曾对 `integrations/my-github-mcp/worker.js` 请求 `start_line=1,end_line=20`，服务端拒绝额外参数，原错误为 `Additional properties are not allowed ('end_line', 'start_line' were unexpected)`；返回 0 行。故旧工具不支持行范围读取。
  - 精确编辑：在测试分支 `audit-mcp-proof-20261224` 创建 `tmp/mcp-tool-proof.txt`，调用 `patch_file` 将唯一匹配行 `MCP_TOOL_PROOF=before` 改为 `MCP_TOOL_PROOF=after`；`searches_applied=1`，其他行保持不变。提交 SHA：`db99c136cfcabc6bf63ba9da66ae1b7d21afb8c7`；新 Blob SHA：`935b4515acfb13a3d05906eaa13ff31258be182a`。
  - 文件删除：调用 `delete_file` 删除测试文件，删除提交 SHA：`6d2d8c764ad6d1b04c558931a3509b1facef418e`；随后 `get_file` 返回 GitHub HTTP 404。
  - 测试分支清理：`delete_branch` 返回 `deleted=true`、`verified_absent=true`，并回读确认分支不存在。测试提交未合并 main。
  - 工具边界：`get_file` 没有 offset/limit/start_line/end_line；`codespaces_list` 只列举 Codespaces，不提供 create/start/exec/terminal；55 项清单不能等同于 Cursor 式云端工作区。
- 相关实际调用证据：测试分支创建时 main SHA `584b28206deedc3cc4146230b41803bdc27b942d`；测试结束时 main SHA `6e08bd6aa8a57824794dc2ef03411105264e18ba`。本轮所有写操作均指定测试分支，没有对 main 调用写入工具。
- 本次新增第 56 项：`get_file_range`，参数 `{repo,path,branch?,start_line,end_line}`；服务端取完整原文件后按 1 起始、闭区间切片，返回 `start_line`、`end_line`、`total_lines`、`total_bytes`、`truncated`、`next_start_line`、`content`。默认每次最多 200 行，环境变量 `MCP_FILE_RANGE_MAX_LINES` 可配置 1–2000 行。超出文件真实行数返回可读错误；超过单次响应上限时截断并提供下一段起始行。该上限限制返回内容，不限制完整文件的上游下载。
- PR #71 [feat(mcp): add bounded get_file_range tool](https://github.com/tianxin1300/openmanus-v2/pull/71) 的代码 Head `14a1ea88188556722a6c3d265154d113e06cefd5` 已通过 CI Run [51598833911](https://github.com/tianxin1300/openmanus-v2/actions/runs/51598833911)：L1 178/178、0 fail；`l1-guardrails` 与 `ui-screenshots` success；`credential-preflight`、`smoke-only-production` skipped（按 PR 流程预期，不计 PASS 也不阻塞）。
- 首次 PR 事件门禁曾因 PR 描述缺少 `APPROVED_FILES_START/END` 固定区块而失败（Run #51598880531、#51599230552）；随后已在 PR 描述补齐 4 个实际变更路径。代码 Head `04f845272c8666c5e0b638e95b4b6b41f79335d6` 的 PR 事件 Run [51599383277](https://github.com/tianxin1300/openmanus-v2/actions/runs/51599383277) 已 success：`l1-guardrails`、`ui-screenshots` success；`credential-preflight`、`smoke-only-production` skipped。
- 部署后外部 GPT Connector 的真实调用仍待完成；未部署前不能声称外部 GPT 已看到新工具。PR 未合并、未部署，等待用户批准。
- PR #71 扩展范围（在原 55 项基线之上新增 `get_file_range` 与其余 14 项；`update_issue` 为既有工具，补齐/确认 labels、assignees 字段）：
  - read：`search_code_context{repo,query,context_lines?}`、`list_file_commits{repo,path,branch?}`、`get_pr_diff{repo,pr_number}`、`get_check_status{repo,ref}`；`get_file_range` 的完整契约见上。
  - write：`batch_patch{repo,branch,patches[]}`、`create_tag`、`create_release`、`update_issue`（labels/assignees）、`set_variable`、`rerun_failed_jobs`。
  - delete + write：`move_file{repo,branch,from_path,to_path}`（同一 Git tree commit 中删除旧路径并创建新路径）。
  - secret：`list_secret_names{repo}`（只读名称/时间戳，不返回值）、`set_secret{repo,secret_name,secret_value}`（GitHub 公钥 + sealed-box 加密）。
  - read：`list_variable_names{repo}`、`download_artifact{repo,artifact_id}`（元信息和需 GitHub 授权的 archive URL）。
  - 工具源代码注册总数目标为 70（55 + `get_file_range` + 14）；风险等级和完整参数契约写入 `integrations/my-github-mcp/README.md`。
- `set_secret` 仅 mock/只读验证；没有调用真实 GitHub Secret PUT，不代表已验证生产写入。加密失败必须 fail-closed，禁止明文回退或在响应/日志中输出 Secret 值。
- 子目录依赖隔离：`integrations/my-github-mcp/package.json` 锁定 `libsodium-wrappers-sumo@0.8.4`；`package-lock.json` 同时精确锁定 `libsodium-sumo@0.8.4`，不修改根 `package.json`/`package-lock.json`。CI 在运行 L1 前仅对该子目录执行 `npm ci --prefix integrations/my-github-mcp`。
- 加密兼容测试：使用 RFC 7748 X25519 固定公钥向量校验 keypair 派生，再以 libsodium sealed-box encrypt/decrypt 验证 `crypto_box_seal` 输出格式与 48-byte overhead；另对 `set_secret` API 做 mock PUT，解密 mock 捕获的 ciphertext 验证 plaintext 与输入一致。此为标准原语向量 + mock 兼容性验证，不是生产 Secret 写入测试。
- 打包增量（Wrangler dry-run 实测，Run #51603342015）：stub 基线 136,740 bytes / 26,825 gzip bytes；带 pinned libsodium 的 Worker 719,614 bytes / 217,855 gzip bytes；增量 **+582,874 bytes（约 569.2 KiB）/ +191,030 gzip bytes（约 186.6 KiB）**。两侧均为 2 个输出文件；该增量是实际 Worker dry-run bundle 输出差，不是 npm 包下载大小。
- 本 PR 不合并、不部署 MCP；真实 Secret 写入测试仍需用户另行授权。

### 5.6 基线 tag 与线程备份

- 边界：先只读确定 056fe8e1 的完整提交、tree 和 frontend 文件哈希；tag 创建、备份导出及任何持久化写入须另行明确批准。
- 验收：基线 tag 指向精确 SHA；备份包含线程索引及必要元数据，敏感内容按权限脱敏；提供校验哈希、数量和恢复演练证据；不把空线程列表误报为完整备份。
- 状态：排队，未实施。

## 6. 当前状态

### 6.1 GitHub 代码状态

- 当前分支：`main`。
- 当前 main SHA（2026-12-25 GitHub branch API 实时回读）：`bb8765657601a8acd408bbbc292186a33ede4a62`。文档先前记录的 `6e08bd6aa8a57824794dc2ef03411105264e18ba` 已过期。
- 最近合并：PR #77，Head `b3503dbcb359df5857781823e1f5a8ca0880a78b`，merge SHA `bb8765657601a8acd408bbbc292186a33ede4a62`。
- 本次文档 PR：PR #55，分支 `docs/project-memory-github-callback-audit`；只更新 `docs/PROJECT_MEMORY.md` 并保持旧文件 `docs/PROJECT-MEMORY.md` 删除；未合并，等待 CI 和用户批准。

### 6.2 生产状态

- Worker：`openmanus-v2`。
- 当前生产 Version ID：`d66168b3-e02d-4bd0-a0cf-15cd7194bce8`（Version 64；Cloudflare API 回读 Deployment ID `3a83e164-48af-4ae8-bc2f-dec4cf795567`，单版本 100% 流量）。
- 上一条已留存完整部署记录的 Version ID：`4a63d77f-48e2-49e3-914b-3a7983888fe9`；Deployment ID：`fb1d9e79-3025-451d-b252-e96ac5b40b33`。
- Version 64 来源 SHA：`80047dd20997b3d7d46ad6773dd61113bb9b65f5`；部署 Run [51608311553](https://github.com/tianxin1300/openmanus-v2/actions/runs/51608311553) success；部署前 Version 63 为 `2f853f5a-d5c9-4bd6-aec1-d2b331b730c2`，Deployment `06c8fc2c-7224-487d-9ee8-01ce955cb6ca`。
- 上一条完整部署记录 Run：[51537242239](https://github.com/tianxin1300/openmanus-v2/actions/runs/51537242239)，completed/success；独立 `smoke-only-production` skipped，但 deploy job 内 mandatory smoke 有实际执行结果。
- PR #56 是源码迁入，不包含生产部署；其 deploy job skipped。

### 6.3 最近生产冒烟结果

- 当前生产 Version：`d66168b3-e02d-4bd0-a0cf-15cd7194bce8`（Version 64；Deployment `3a83e164-48af-4ae8-bc2f-dec4cf795567`；100% 流量）。
- Version 64 当前 Service Token 线程索引冒烟 Run [51608311553](https://github.com/tianxin1300/openmanus-v2/actions/runs/51608311553)：HTTP 200、JSON 解析成功，`repos=["tianxin1300/openmanus-v2"]`、`tasks_length=0`、request ID `cc15c31e-44e8-4ee6-99d1-c71eea41c57e`。该结果只说明该 Service Token/query 请求返回的索引范围；**不代表**当前用户 GitHub App 的已选仓库集合，也不能用于证明 `openmanus-gateway` 未被选中或未获 Installation 授权。
- 同一 Run 的匿名访问 HTTP 302 PASS；Access Service Token 会话 HTTP 200 PASS；线程索引 HTTP 200 / JSON 解析成功 PASS。Run 日志显示 Version 64 `d66168b3-e02d-4bd0-a0cf-15cd7194bce8`。
- 上一条已完整留存的生产冒烟（Version `4a63d77f-48e2-49e3-914b-3a7983888fe9`，Run #51537242239）：未认证 HTTP 302 PASS；Service Token 会话 HTTP 200 PASS；线程索引 HTTP 200、JSON 解析成功 PASS；`repos=["tianxin1300/openmanus-v2"]`；`task_count=0`；请求 ID `c0b5144c-b26c-4e88-adc4-911c961d0165`。
- Version 62 `b7fb8096-2f99-42c5-80dd-c4c0a39185c9` 本身未取得独立冒烟结果，之后已被 Version 63、64 替代；当前生产 Version 64 的完整冒烟已通过。
- 当前已报告仓库结果仍只有 v2；本次没有当前 Version 的失败项或回滚执行证据。

### 6.4 当前已选仓库异常

- 当前已知预期已选仓库：`tianxin1300/openmanus-gateway` 与 `tianxin1300/openmanus-v2`。
- Service Token 线程索引冒烟按 query 参数返回 `tianxin1300/openmanus-v2`；这是该次请求的 repo 查询范围，不是 GitHub App selected 仓库集合的回读。
- 因此现有 Service Token 冒烟不能据以认定“已选/可见集合只剩 v2”，也不能证明 gateway 被取消选择。当前 GitHub App selected 集合仍需通过当前用户认证的 GitHub App 状态接口读取；Installation 实时授权范围与持久化 selectedRepositoryIds 也需分别核对。
- 不猜测原因、不自动改选。按第 3.4 节分别读取认证用户的 GitHub App 状态（selected 标志）与 Installation 实时范围；Service Token 线程索引只作为指定 query 范围的接口冒烟，不替代仓库选择验收。

### 6.5 回滚命令（记录，不表示执行）

```bash
npx --yes wrangler@4 rollback 5d5853b0-e2ea-4aa5-90b4-18242a56baa6 --name openmanus-v2 --message "Automatic rollback"
```

### 6.6 更新规则

每次合并或部署后，必须追加审计记录并更新本节：main SHA、PR/Head/merge SHA、生产 Version、Deployment ID、Actions Run 链接、上一版 Version、回滚命令、每项冒烟的实际结果、失败与回滚结果、已选仓库和线程索引回读。旧状态保留在历史审计记录，不得静默覆盖。

### 6.7 my-github-mcp 源码迁入状态

- 本次任务创建分支时 main SHA：`6e08bd6aa8a57824794dc2ef03411105264e18ba`。MCP 原始工具数为 55，完整实测清单与结论见第 5.5 节。
- PR #71 [expanded MCP tools + sealed-box](https://github.com/tianxin1300/openmanus-v2/pull/71) 已合并；锁定 Head `013595f4419904c1800824d9e1292204d5d4c3aa`，merge SHA `14a2b398a4df07cbeef3eae6ba7aa6e9a1b7fb84`。源码声明 70 项；新增 14 项加上此前 `get_file_range`，`update_issue` 是既有工具扩展。合并前 CI Run [51604287714](https://github.com/tianxin1300/openmanus-v2/actions/runs/51604287714) success；该合并没有部署 MCP Worker，当前生产 MCP 仍为旧工具目录。
- V2 迁入 PR #56 历史 merge SHA `92a28cf696a7b8649b1344119df54a9a7dbad501`；文件：`integrations/my-github-mcp/worker.js`、`wrangler.toml`、`README.md`、`tests/l1/my-github-mcp.test.mjs`，并修改 `scripts/check-line-budget.mjs`。
- PR #56 CI Run #51543898930：L1 116/116、0 fail；line budget、secret scan、部署脚本语法检查成功；UI screenshots success。credential-preflight、smoke-only-production、deploy skipped；未部署。
- 旧 PR #38 迁入记录：merge SHA `40b7975d755f2ca44485b15bfd894c9a1aff1200`；Run #51403379643 为 97/97、0 fail；Version `e8854cf5` 是上次迁入时期历史记录。PR #44 恢复 V29 时曾有意从树中删除 Worker 三文件和测试；PR #56 已重新迁入。97/97 和 `e8854cf5` 均不得当作当前生产状态。
- 精确编辑、删除文件已按第 5.5 节完成受控测试分支实测；Worker Secret 写入能力未在本轮测试，不作推断；本轮 MCP 外部 Connector 工具目录实测为 55 项。第 56 项 `get_file_range` 的 PR/CI/部署后外部 GPT 调用状态须以本 PR 后续证据更新。
- PR #38 merge tree 与当前 main tree 的逐文件差异、PR #44 删除清单及分类见审计记录 2.2。

### 6.8 2026-12-24 MCP 部署链迁移与 V2 冒烟复核

- Cloudflare API 已解绑旧 `my-github-mcp` Workers Builds 配置：旧配置 GET 返回 HTTP 404、triggers GET 返回空数组；Worker、现有绑定与活动部署均保留。解绑动作及回读证据见本轮 PR #73 对话记录。
- PR #73 的 V2 Actions 部署流水线使用 GitHub `production` Environment Secrets `CLOUDFLARE_API_TOKEN`、`MCP_DISPATCH_TOKEN`。部署前只检查两个 Secret 是否存在（缺失按名称报错，不读取或回显值），并通过 Cloudflare API 自检 Builds 配置 HTTP 404 与 triggers 为空；不再依赖人工设置的 `MCP_LEGACY_WORKERS_BUILDS_DISABLED`。部署后校验唯一 100% 流量 Version，并对生产 `tools/list` 的实际工具名和数量与 `worker.js` 源码声明逐项比对。工具清单不一致自动回滚到部署前 Version 并将 Run 标红。
- V2 Worker `openmanus-v2`：当前 Version 64 `d66168b3-e02d-4bd0-a0cf-15cd7194bce8`、Deployment `3a83e164-48af-4ae8-bc2f-dec4cf795567`，Cloudflare API 显示单一 Version 100%。来源 main SHA `80047dd20997b3d7d46ad6773dd61113bb9b65f5`，部署 Run [51608311553](https://github.com/tianxin1300/openmanus-v2/actions/runs/51608311553) success。Version 62 `b7fb8096-2f99-42c5-80dd-c4c0a39185c9` 已被替代，不再活动。
- Version 64 配置回读共 29 个 bindings：6 个 Wrangler 声明的资源绑定（`ASSETS`、`CF_VERSION_METADATA`、`TASKS`、`CONNECTIONS`、`AUDIT`、`MY_GITHUB_MCP`）全部存在；另有 11 个 plain-text、12 个 secret-text。只读取绑定名称/类型，未读取任何 Secret 值。
- Version 64 三项生产冒烟均 PASS，详见 6.3。Version 62 没有单独补测；其后 PR #72 对 main 的部署完成了当前 Version 64 的正式部署与冒烟。未发生回滚。
- 本 PR 对 `.github/workflows/ci.yml` 的 push 事件增加 MCP-only 路径忽略，避免 MCP 迁移合并意外触发 V2 Worker 生产部署；PR 事件仍运行原有完整 CI。

### 6.9 后台任务事件流与后台任务面板（code/background-task-panel）

- 前置：PR #86 门禁豁免新增前端文件；用户建 GitHub Secret `RUNNER_ACCESS_CLIENT_ID` / `RUNNER_ACCESS_CLIENT_SECRET`（Access 服务令牌 `openmanus-runner` + Service Auth 策略），Wrangler 变量 `RUNNER_ACCESS_SERVICE_NAME = "openmanus-runner"`（部署使用 `--keep-vars`）。
- 唯一事件源：任务自身 `TaskRecord`（`userId\0repo\0taskId`）存 `ev:<seq>` 事件（上限 5000 条），类型 `status`/`step`/`ci`/`deploy`/`exec.started`/`command.started`/`output`/`command.finished`/`exec.finished`。状态、步骤、CI、部署变化在 `TaskRecord /update` 统一生成事件。
- SSE：`GET /api/tasks/:id/events?repo=`，先做任务归属校验，按 `Last-Event-ID`（或 `?after=`）补齐后实时推送，15s 心跳，任务终态且无待定 CI/部署时发 `end`。
- Runner 认领：派发前执行器在任务 `TaskRecord` 写 `claim:<toolCallId>`，并在 `TASKS` 中放 `__runner_claim__\0repo\0taskId\0toolCallId` 指针实例（无新 DO 类、无 migration）。Runner 首步用 Access 服务令牌 `POST /api/runner/claim`（带 run_id），Worker 经 `get_run` 核对 workspace-runner.yml、workflow_dispatch、main、进行中、首次运行、标题含 tool_call_id 且创建于派发之后，才在响应里发单次令牌；DO 只存 SHA-256。认领窗口 30 分钟（自派发），令牌有效期 15 分钟（自认领成功），执行结束即作废。令牌不经派发参数。
- 逐行推送：用户命令仍以 `nobody` 执行（`env -i`），按行输出 NDJSON；runner 用户的推送进程每 500ms/50 条批量 `POST /api/runner/events`，Worker 按批次 seq 去重。推送失败不影响执行；若本次调用未收到任何推送，执行器把最终日志尾部写入事件流兜底。
- 前端：删除 2.5s `poll()`；任务卡、标签页由 SSE 事件驱动，列表在可见性恢复、状态事件和流结束时刷新一次。新增 `task-stream.mjs`、`task-panel.mjs`、`task-panel.css`；V37 菜单（`home.mjs`、`menus.mjs`）未改。
- 附带修复：workspace-runner.yml 内联命令策略正则 `\.\.(?:/|$)` 未转义 `/`，在 Node 中是语法错误，导致 Runner 批处理脚本无法启动；改为 `\.\.(?:\/|$)`，并新增 L1 用例实际执行该脚本。


- 允许改动：仅 `docs/PROJECT_MEMORY.md`（更新）和 `docs/PROJECT-MEMORY.md`（删除）。
- 禁止改动：上述两项以外的任何文件，包括代码、测试、CI、配置和截图。
- 本 PR 只负责维护唯一项目记忆文档并回收旧文件，不实施第 3 节待批准方案。
- CI 全绿后停止，等待用户明确批准合并。


## 附录 A：旧版项目记忆的历史记录（来源：原 docs/PROJECT-MEMORY.md）

本附录回收旧文件中仍有价值的项目事实。原文件最早可核实于 2026-12-23 08:05:13 UTC 的 PR #1 合并提交 `dc988c41adc6bf3dac9d16521f3d074ed41932cf`；旧文件共 77 行。以下记录属于当时状态，不代表当前生产状态或当前授权。

### A.1 项目定位与范围（与正文合并后的权威规则）

- 唯一开发仓库：`tianxin1300/openmanus-v2`；长期收敛分支为 `main`。
- 旧仓库 `openmanus-gateway` 已冻结，只作历史取证与必要的旧凭据读取；不开发、不搬运、不回收其分支。
- BYOA：用户连接自己有权使用的 AI 账户/API Key/本地 Runtime，由唯一 Total Agent 统筹规划、分工、交接、互审、验证、交付。
- 不转售 Token、不池化用户 Key；网页订阅不等于 API 权限；禁止 Cookie、浏览器会话和登录态抓取。
- ACP、Agent Network、Marketplace、Agent Store 本版不做，排到 P7 再议。
- 聊天是唯一用户工作入口；聊天、执行、审批共用同一执行信封、Policy、Audit、任务状态机和 Durable Object 任务记录。
- 主链：Access 身份 → task_id → 项目/仓库绑定与执行信封 → Default Deny Policy → Audit → 临时分支 → 精确文件补丁 → CI 验证 → PR → `AWAITING_APPROVAL`。
- `POST /api/tasks` 只能是同一 orchestrator 的 API 别名，不得形成第二执行器。
- 任务按 authenticated user + repo + task_id 隔离；禁止单槽覆盖。
- 服务端独占验证、PR、审批节点状态写入权。模型只能生成和调整普通计划节点。
- 合并与生产部署分别需要用户明确授权；真实验收 PR 不得自行合并。
- GitHub 操作只允许经 `MY_GITHUB_MCP` Service Binding 和 MCP 工具完成；V2 中禁止 `GITHUB_TOKEN`、直连 GitHub API 和平行旧实现。
- `MCP_DISPATCH_TOKEN`、`AI_API_KEY`、Access Service Token Secret 只能作为 Cloudflare Worker Secrets，不得进源码、Vars、日志、PR、Artifact 或用户可见输出。

### A.2 PR #1—#5 历史合并基线（历史记录，不代表当前 main）

以下 SHA 是旧文档在 2026-12-23 记录的合并历史：
- PR #1：`dc988c41adc6bf3dac9d16521f3d074ed41932cf`。
- PR #2：`08a67c1a40bc402994defa57956d0e0de2b277a9`。
- PR #3：`2b86f232c0dc31b3902644099a3b771ce6cbb5ce`。
- PR #4：`89b2f058448d78f270c5c90eaad1218661a27ac2`。
- PR #5：`c46e8628b82616492aba181f38348a7abb3c4b07`。
- PR #5 CI 历史 Run：[51297900715](https://github.com/tianxin1300/openmanus-v2/actions/runs/51297900715)。当时 L1 guardrails 与 UI screenshots 成功；credential-preflight/deploy 为有意禁用的 skipped，不计为通过。
- 旧文档曾记载“PR #1 OPEN / 唯一 PR / 只允许 code/v2-p0-foundation 分支”等状态；这些记录已经过期，不得作为当前分支或 PR 状态依据。

### A.3 GitHub MCP Service Binding 历史实施（PR #5）

- PR #5 [feat(v2): route GitHub execution through my-github-mcp Service Binding](https://github.com/tianxin1300/openmanus-v2/pull/5) 已合并。
- 当时 `src/tools/github.mjs` 的直接 GitHub REST/token 实现替换为 MCP `tools/call`，覆盖 `get_branch`、`get_commit`、`get_tree`、`get_file`、`create_branch`、`patch_file`、`create_file`、`list_runs`、`list_run_jobs`、`create_pr`。
- 当时 `wrangler.toml` 的 `MY_GITHUB_MCP` Service Binding 指向 `my-github-mcp` production environment。
- 当时 V2 不再读取 `GITHUB_TOKEN`，不再直连 GitHub REST API；旧实现函数和读写路径已删除，不留兼容层。
- 当时 `tests/l1/github-mcp.test.mjs` 覆盖 MCP Service Binding 调用、分支/补丁/CI/PR 流程和 fail-closed；README 已说明 V2 GitHub 操作走 MCP Service Binding。

### A.4 初期 Cloudflare 部署与配置记录（仅历史快照）

旧文档于 2026-12-23 记录的初期状态如下，**不得覆盖正文当前状态，也不得据此执行 Secret 或 Access 操作**：
- Cloudflare 账户标识：`09ed899db903b3657d82a62425f6afec`。
- 当时 V2 Worker `openmanus-v2` 来源 main SHA：`c46e8628b82616492aba181f38348a7abb3c4b07`。
- 当时 Worker Version ID：`f383a07e-7f7c-4bda-94e9-7cf676b3e243`。
- 上传内容：24 个 ES modules、6 个静态资源；6/6 资产上传完成。
- Durable Object：`TASKS` → `TaskRecord`、`AUDIT` → `AuditRecord`，migration tag `v1`，`new_sqlite_classes` 随版本上传。
- 当时回读绑定：`ASSETS`、`TASKS`、`AUDIT`、`MY_GITHUB_MCP`；Vars 曾包含 `PROVIDER=groq`、`AI_MODEL=openai/gpt-oss-120b`、Access Team Domain/AUD、`AUTH_ALLOWED_REPOS=tianxin1300/openmanus-v2`。
- 当时 V2 专属 Cloudflare Access 应用 ID：`6fdabd5d-369c-49e1-83b1-b7d54f9a806f`，域名 `openmanus-v2.tianxinyuan881.workers.dev`；旧文档记录当时只有邮箱 allow policy，尚无 Service Token/Service Auth policy。
- 当时旧 Worker `openmanus-gateway` 的 `GROQ_KEYS` 是可读 plain_text binding，记录长度 56；旧文档称尚未转移到 V2。不得据此读取、迁移或输出任何 Secret。
- 当时旧文档记录 V2 Worker Secret 列表为空，`AI_API_KEY` 与 `MCP_DISPATCH_TOKEN` 未写入。
- 当时记录 `my-github-mcp` Worker 为现有生产 Worker；其原 `MCP_DISPATCH_TOKEN` 和旧 Gateway 连接未修改。
- V2 的 `MY_GITHUB_MCP` Service Binding 当时已部署，但真实 MCP 工具调用尚未验证。
- 当时 GitHub Actions 的 `credential-preflight` 与 `deploy` jobs 在 PR #5 中显式设置 `if: false`；生产部署由已授权 Cloudflare API 直接执行，不经过 Actions deploy job。

### A.5 初期未完成项与后续顺序（历史待办，需重新取证）

旧文档当时记录的阻塞与待办：
- Cloudflare 工具安全检查拦截了将 MCP dispatch token 与旧 `GROQ_KEYS` 转写为 Worker Secrets 的组合写入；当时调用在执行前被拦截，未产生 Secret 写入。
- 当时 `AI_API_KEY` 未设置；旧 `GROQ_KEYS` 长度 56 仍在旧 Worker。
- 当时 V2 `MCP_DISPATCH_TOKEN` 未设置，V2 → `my-github-mcp` 的真实 MCP 工具调用未验证。
- 当时 Access Service Token 与 `non_identity`/Service Auth policy 尚未创建。
- 当时匿名请求拦截状态码、Service Token 请求的 `/api/session` 状态码尚未实测。
- 当时真实聊天端到端任务尚未运行，没有 task_id、临时分支、任务 CI Run、测试 PR 或 `AWAITING_APPROVAL` 状态轨迹。
- 当时后续顺序为：通过受支持安全操作配置 AI 与独立 MCP dispatch Secret；验证 MCP Service Binding；创建并实测 Access Service Token；验证匿名拦截和 Service Token 会话；执行真实聊天小任务并停在 `AWAITING_APPROVAL`；按证据更新记忆文档。
- 上述状态均是历史快照；是否仍未完成必须以当前 Cloudflare/GitHub 实测证据重新确认，不得将其当成当前状态。

### A.6 历史授权记录（不构成当前授权）

旧文档曾记录用户当时批准 PR #5 合并、Cloudflare API 直接部署 V2、读取旧 `GROQ_KEYS` 并写入 V2 `AI_API_KEY` Secret、配置 MCP Service Binding、创建/实测 Access Service Token，以及执行真实端到端小任务。**这些授权仅属于当时任务背景，不是当前授权，不得据此进行任何 Secret 读取/写入、Access 改动、部署、合并或生产操作。**当前所有高影响操作必须重新取得明确授权。

### A.7 旧文档回收说明

- 本附录回收原 `docs/PROJECT-MEMORY.md` 中仍有效的项目定位、执行链、安全规则、PR #1—#5 历史、MCP Service Binding 实施历史、初期 Cloudflare 部署快照、初期未完成项和历史授权边界。
- 与正文重复的规则以正文为唯一权威表述；本附录保留历史细节和时间语境。
- 原文件删除后，`docs/PROJECT_MEMORY.md` 成为唯一项目记忆文档。