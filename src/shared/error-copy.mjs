// Human copy for machine error codes (segment 3 bare-error sweep,
// invariants 4/7). Every user-visible JSON error exit goes through
// shared/http json(), which injects `message` from here when the
// caller only supplied a code — a bare English code can no longer
// reach the UI. Codes stay in `error` for machines/audit; message is
// the only field the frontend renders. Inventory and the internal
// exceptions live in docs/bare-error-inventory.md.
const COPY = {
  unauthorized: "登录状态已失效，请刷新页面重新登录后再试。",
  user_auth_required: "需要先登录才能执行这项操作，请登录后重试。",
  user_identity_required: "当前身份无法执行这项操作，请用登录账号重试。",
  service_read_only_scope: "当前服务凭据只有只读权限，操作已拒绝且没有产生修改。",
  policy_denied: "当前账号没有执行这项操作的权限，操作已在产生副作用前拒绝。请检查账号权限和仓库授权范围后重试。",
  not_found: "找不到请求的资源，没有确认任何修改成功。请检查地址后重试。",
  method_not_allowed: "这个接口不支持当前请求方式，操作没有执行。",
  invalid_json: "请求内容不是有效的 JSON，操作没有执行；请刷新后重试。",
  repo_required: "请先选择目标仓库，任务尚未创建。",
  invalid_repository: "仓库名称格式不正确，请使用 owner/repo 格式后重试。",
  repository_not_allowlisted: "目标仓库不在当前 GitHub App 授权范围内，未读取或修改仓库。请在 GitHub App 安装设置中加入该仓库后重试。",
  repository_not_authorized: "当前账号未获授权访问目标仓库，未读取或修改仓库。请检查 GitHub App 授权范围后重试。",
  github_app_not_connected: "GitHub App 尚未连接，操作没有执行。请先完成 GitHub 连接后重试。",
  github_app_not_configured: "GitHub App 尚未完成服务端配置，操作没有执行；请联系管理员。",
  github_app_access_unavailable: "GitHub App 授权状态暂时无法核验，当前操作已停止，未读取或修改仓库。请检查 Installation 和审计服务后重试。",
  task_not_found: "找不到这条任务记录，可能已被删除或不属于当前账号；没有对仓库执行操作。请确认任务和仓库后刷新。",
  thread_not_found: "找不到这条对话，可能已归档或不属于当前账号。请从对话列表重新打开。",
  task_cancelled: "任务已取消，本次操作没有继续执行。已完成的部分和分支改动会保留，可从对话中查看后决定下一步。",
  task_update_conflict: "任务状态刚刚被更新，与本次操作冲突，已保留最新状态且没有重复执行。请刷新任务状态后重试。",
  task_not_active: "任务当前不在可执行状态，任务状态没有改变。请刷新任务卡查看当前进度。",
  task_not_awaiting_approval: "这条任务当前不在等待批准状态，没有可批准的操作；请刷新任务状态确认。",
  no_pending_approval: "这张审批卡已经处理完了，没有重复执行；结果在对话里，刷新后也保持一致。",
  approval_pending: "上一步还在等你批准，批准前我不会执行，也没有对仓库做任何改动。点上面卡片的「批准执行」我就继续；不想做了就点「拒绝」，处理完再发新消息。",
  approval_action_mismatch: "审批卡片已过期或与当前待办不匹配，这次批准没有执行；请刷新对话后重试。",
  approval_expired: "等待审批已超过时限，审批已过期；没有执行写操作。Diff、PR 与审计证据仍保留可查。",
  invalid_decision: "批准决定无效，这次没有执行任何操作；请在审批卡上重新选择批准或拒绝。",
  audit_unavailable: "审计记录无法写入，安全要求未满足，操作已停止；没有继续执行仓库修改。请检查审计服务后重试。",
  task_budget_exceeded: "任务级预算已超限，这一轮已停在失败步；已完成步数见回复，点「从失败步重试」可续跑。",
  chat_turn_not_failed: "这一轮当前不在失败状态，没有可重试的失败步；请刷新对话确认最新状态。",
  chat_turn_mismatch: "重试目标与当前失败轮次不一致，没有重复执行；请刷新对话后从失败消息重试。",
  invalid_title: "标题格式无效，没有保存；请修改标题后重试。",
  no_valid_fields: "没有可保存的有效修改，任务记录未改变。",
  invalid_target_repo: "目标仓库无效或与当前仓库相同，移动没有执行；请选择其他仓库后重试。",
  path_required: "请提供文件路径后再试，当前没有读取任何文件。",
  invalid_ref: "分支或引用名称无效，没有读取文件；请确认分支名后重试。",
  branch_head_missing: "无法确认目标分支的最新提交，操作已停止且没有写入；请稍后重试。",
  file_not_found_on_branch: "在当前分支找不到该文件，没有确认任何修改；请确认文件路径和分支后重试。",
  evidence_not_found: "找不到对应的执行证据记录；请确认任务和仓库后刷新。",
  task_id_or_correlation_id_required: "缺少任务或关联标识，无法查询证据；请从任务详情进入后重试。",
  invalid_repository_selection: "仓库选择无效，没有保存；请重新勾选仓库后重试。",
  repository_outside_live_installation_scope: "所选仓库不在当前 GitHub App 安装授权范围内，没有保存；请先在 GitHub App 设置中加入该仓库。",
  secret_value_required: "缺少要保存的密钥值，没有写入任何内容。",
  invalid_secret_name: "密钥名称格式无效，没有写入；请按命名规则修改后重试。",
  reserved_platform_key_denied: "该名称是平台保留项，不能用作密钥名；没有写入任何内容。",
  invalid_target: "密钥保存目标无效，没有写入任何内容。",
  invalid_kind: "密钥类型无效，没有写入任何内容。",
  repo_required_for_github_target: "保存到 GitHub 目标时必须指定仓库，没有写入任何内容。",
  runner_principal_required: "Runner 服务身份校验未通过，这次上报已拒绝；请检查 Runner 服务令牌配置后重试。",
  internal_error: "服务暂时无法完成请求，操作已停止，未确认任何修改成功。请查看任务运行记录和审计状态后重试。",
  no_healthy_model: "模型池当前没有健康可用的模型，自检未通过；请检查模型探针结果后重试。",
  model_probe_failed: "模型探针执行失败，自检未通过；请查看自检分段结果后重试。",
  self_check_repo_unconfigured: "自检仓库未配置，自检没有执行；请检查服务端仓库配置。",
};

export function humanErrorMessage(code, status = 0) {
  const key = String(code || "").trim();
  if (COPY[key]) return COPY[key];
  if (/^provider_/i.test(key)) return "模型服务暂时不可用，建议稍后再发一次；你这条消息已经保留。";
  if (/_not_found$/.test(key)) return "找不到请求的任务、文件或仓库资源；没有确认任何修改成功。请检查仓库、分支和路径后重试。";
  if (/_denied$|_forbidden$/.test(key)) return "当前账号无权执行这项操作，未进行修改。请检查账号权限和仓库授权范围后重试。";
  if (/_required$/.test(key)) return "请求缺少必填内容，操作没有执行；请补全后重试。";
  if (/^invalid_|_invalid$/.test(key)) return "请求内容无效，操作没有执行；请检查输入后重试。";
  if (/_timeout$|_timed_out$/.test(key)) return "操作等待超时（超时分类），没有确认执行成功；请查看任务状态后重试。";
  if (/_conflict$/.test(key)) return "目标资源状态已经变化，操作没有继续执行。请刷新任务状态并确认目标后重试。";
  if (/_exceeded$/.test(key)) return "已达到上限，操作已停止且没有继续执行；请查看回复中的上限说明后重试。";
  if (/_unavailable$|_failed$|_error$/.test(key)) return "服务暂时无法完成请求，操作已停止，未确认任何修改成功。稍后点重试即可。";
  if (status === 401) return COPY.unauthorized;
  if (status === 403) return "当前账号无权执行这项操作，未进行修改。请检查账号权限和仓库授权范围后重试。";
  if (status === 404) return COPY.not_found;
  if (status === 409) return "目标资源状态已经变化，操作没有继续执行。请刷新任务状态并确认目标后重试。";
  if (status >= 500) return COPY.internal_error;
  return "请求未能完成，当前操作没有确认成功。点重试可再试一次；若反复失败，请确认目标仓库和权限后重新发送。";
}
