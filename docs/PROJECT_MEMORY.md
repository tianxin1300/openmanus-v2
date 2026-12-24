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
| 项目区新建对话 | 动态生成 | 新建对话 | 调用 `onNewChat()` 聚焦输入框 | 一致 |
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

当前处理函数：`src/orchestrator/github-app.mjs`，约第 328–460 行。

| 路径 | 当前代码执行 | HTTP / Location | 最终页面 |
|---|---|---|---|
| Installation 更新：`setup_action=update` | 没有识别 setup_action，先校验 state | 通常 `400`，无 Location | GitHub callback 纯文本拒绝页 |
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
- GitHub App 已连接：从 `appData.repositories` 取 `selected=true` 的仓库，作为 `allowedRepos`。
- GitHub App 未连接：才回退到 `AUTH_ALLOWED_REPOS`。

因此，连接状态正常时，左上角仓库列表不由 `AUTH_ALLOWED_REPOS` 决定。

**2. Installation 更新回调**

当前 callback 不识别 `setup_action=update`，因此：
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

所以只剩 v2 的直接含义是：当前前端收到的已选仓库集合中没有 gateway，或者 gateway 已不在实时 Installation 范围内。

**6. 目前能证明什么，不能证明什么**

已由源码证明：
- `AUTH_ALLOWED_REPOS` 不是连接成功后的仓库列表来源。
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

## 5. 待办队列

### 5.1 GitHub 跳转闭环修复

- 边界：按第 3 节待批准方案；仅限 `src/orchestrator/github-app.mjs`、`frontend/js/app.mjs`、`frontend/js/tools-sheet.mjs`、`frontend/js/i18n.mjs`。不改 `home.mjs`、`menus.mjs`、存储结构。
- 验收：
  - 模拟 `setup_action=update`：callback 最终 302 到 `/?github_app=updated`，不写连接记录；前端以登录身份刷新并打开仓库设置弹窗。
  - OAuth 成功：最终 302 到首页 connected 状态；登录后刷新并打开仓库设置弹窗。
  - 拒绝/失败：最终 302 到首页 error 状态；登录后打开弹窗并显示双语错误提示。
  - 三条路径逐条报告最终落点 URL、登录状态、刷新结果和弹窗是否打开，不许只报状态码。
  - 已选仓库排在列表前面，新授权仓库默认未勾选。
  - 所有回调不返回纯文本；OAuth 正常成功仍验证 state/PKCE。
  - gateway 由用户重新勾选后，选择器、项目区和线程索引均包含两个仓库。
- 状态：待批准、未实施。

### 5.2 CI 门禁

- 边界：独立 PR；只改 CI/workflow 和必要测试，不夹带业务代码。
- 验收：前端基线冻结门禁以 056fe8e1 的 frontend 文件哈希为准；只允许已批准白名单偏离；PR 文件清单必须匹配批准清单；新增/删除行数异常门禁输出明确失败原因；UI 截图必须与基线对比且空状态不能冒充首页验收；CI 全绿后停等合并批准。
- 状态：排队，未实施。

### 5.3 垃圾版本清理

- 边界：只做生产 Worker/Pages 版本和部署记录盘点；不删除仍可回滚的版本、不清理活动生产版本、不做破坏性删除，除非另获明确批准。
- 验收：列出版本 ID、创建时间、来源 SHA/分支、流量状态、回滚依赖；识别重复或无用版本；先提交只读清单，删除动作单独批准。
- 状态：排队，未实施。

### 5.4 callback 配置化

- 边界：只审查 GitHub App callback URL 的代码、Wrangler/环境配置与部署配置；不得修改 Secret、GitHub App 控制台配置或生产 URL，除非另获批准。
- 验收：开发/预览/生产环境 callback 来源明确；配置缺失 fail-closed；OAuth redirect_uri 与 GitHub App 注册值一致；测试覆盖不同环境且不泄露凭据。
- 状态：排队，未实施。

### 5.5 my-github-mcp 工具能力核实

- 已完成：my-github-mcp 源码迁入 `integrations/my-github-mcp/`，包含 `worker.js`（55 项工具）、`wrangler.toml`、`README`；测试文件 `tests/l1/my-github-mcp.test.mjs` 覆盖配置、Token 鉴权、工具 Schema、外部 Bearer 调用和密钥脱敏，全量测试结果为 97/97。
- 历史交付：PR #38 已合入 main，merge SHA `40b7975d`；部署 Version `e8854cf5`；本地探针已清理。上述是已记录交付信息，当前精确文件 SHA、部署完整 Version ID 和测试 Run 仍需在能力核验时回读确认。
- 剩余边界：只读核实以下能力，不得在核实前宣称完成：
  1. 精确编辑能力（精确匹配、多段补丁、唯一命中和失败关闭）；
  2. 删除文件能力及其权限/分支约束；
  3. 写入 Worker Secret 的能力及授权/脱敏约束；
  4. GPT 与谷歌模型是否共用同一工具入口、同一工具注册与策略链。
- 验收：逐项给出源码文件、注册点、调用者、权限策略、测试文件、实际调用证据和 SHA；缺少实测证据的能力保持未验证。
- 状态：源码迁入已完成；四项能力核验待办。

### 5.6 基线 tag 与线程备份

- 边界：先只读确定 056fe8e1 的完整提交、tree 和 frontend 文件哈希；tag 创建、备份导出及任何持久化写入须另行明确批准。
- 验收：基线 tag 指向精确 SHA；备份包含线程索引及必要元数据，敏感内容按权限脱敏；提供校验哈希、数量和恢复演练证据；不把空线程列表误报为完整备份。
- 状态：排队，未实施。

## 6. 当前状态

### 6.1 GitHub 代码状态

- 当前分支：`main`。
- 当前 main SHA：`2e9a2abf0e9ebf80230f4a096e735e7abaa2b499`。
- 最近合并：PR #54，Head `50cf9d091175c42f811c37e51cb711101b66c225`，merge SHA `2e9a2abf0e9ebf80230f4a096e735e7abaa2b499`。
- 本次文档 PR：独立分支 `docs/project-memory-github-callback-audit`；仅创建 `docs/PROJECT_MEMORY.md`，等待 CI 和用户批准；不得自行合并。

### 6.2 生产状态

- Worker：`openmanus-v2`。
- 当前生产 Version ID：`4a63d77f-48e2-49e3-914b-3a7983888fe9`。
- 当前 Deployment ID：`fb1d9e79-3025-451d-b252-e96ac5b40b33`。
- 上一版 Version ID：`5d5853b0-e2ea-4aa5-90b4-18242a56baa6`。
- 上一版 Deployment ID：`88a64b3f-b7cc-405b-abcf-66091041ec35`。
- 生产部署 Run：[51537242239](https://github.com/tianxin1300/openmanus-v2/actions/runs/51537242239)，结论 completed/success。
- Job：`l1-guardrails` success；`credential-preflight` success；`ui-screenshots` success；`deploy` success；独立 `smoke-only-production` skipped（此 job 的 skipped 不算 PASS；生产 deploy job 内的 mandatory smoke 有实际执行结果）。

### 6.3 最近生产冒烟结果

- 未认证状态：HTTP 302，进入认证流程，PASS。
- Service Token 会话：HTTP 200，PASS。
- 线程索引：HTTP 200，JSON 解析成功，包含 `repos` 与 `tasks`，PASS。
- 线程索引 `repos=["tianxin1300/openmanus-v2"]`。
- `task_count=0`（日志字段 `tasks_length=0`）。
- 线程索引请求 ID：`c0b5144c-b26c-4e88-adc4-911c961d0165`。
- 没有失败，没有触发回滚。

### 6.4 当前已选仓库异常

- 当前已知预期已选仓库：`tianxin1300/openmanus-gateway` 与 `tianxin1300/openmanus-v2`。
- 当前生产线程索引实际只返回：`tianxin1300/openmanus-v2`。
- 因此当前异常是“已选/可见集合只剩 v2”；gateway 是否仍在 Installation 实时授权范围、生产连接记录是否仍含 gateway ID、最近 PUT 是否覆盖选择，尚无生产持久化记录证据。
- 不猜测原因，不自动改选；按第 3.4 节只读核验后，由用户在部署后重新勾选 gateway 与 v2，再验收选择器、项目区和线程索引两仓库齐全。

### 6.5 回滚命令（记录，不表示执行）

```bash
npx --yes wrangler@4 rollback 5d5853b0-e2ea-4aa5-90b4-18242a56baa6 --name openmanus-v2 --message "Automatic rollback"
```

### 6.6 更新规则

每次合并或部署后，必须追加审计记录并更新本节：main SHA、PR/Head/merge SHA、生产 Version、Deployment ID、Actions Run 链接、上一版 Version、回滚命令、每项冒烟的实际结果、失败与回滚结果、已选仓库和线程索引回读。旧状态保留在历史审计记录，不得静默覆盖。

### 6.7 my-github-mcp 源码迁入状态

- 源码已迁入 `integrations/my-github-mcp/`，包括 `worker.js`（登记为 55 项工具）、`wrangler.toml` 和 `README`。
- 测试：`tests/l1/my-github-mcp.test.mjs`；覆盖配置、Token 鉴权、工具 Schema、外部 Bearer 调用、密钥脱敏；登记的全量结果为 97/97。
- PR #38 已合入 `main`，merge SHA `40b7975d`；部署 Version 记录为 `e8854cf5`；本地探针已清理。
- 上述交付事实已登记；精确编辑、删除文件、写入 Secret，以及 GPT/谷歌模型共用同一工具入口仍属待核实能力，不得据此推断为已完成。
- 精确文件 SHA、完整部署 Version ID、97/97 对应的 Actions Run 证据，须在后续能力核验时回读补齐。

## 7. 本次文档 PR 验收边界

- 允许改动：仅 `docs/PROJECT_MEMORY.md`。
- 禁止改动：任何其他文件，包括现有 `docs/PROJECT-MEMORY.md`、代码、测试、CI、配置和截图。
- 本 PR 只负责建立项目记忆文档，不实施第 3 节待批准方案。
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