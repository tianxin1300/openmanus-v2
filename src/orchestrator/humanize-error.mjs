export function extractMachineCode(raw) {
  const msg = String(raw instanceof Error ? raw.message : raw || "").trim();
  if (!msg) return "unknown_error";
  const prefix = msg.match(/^([a-z][a-z0-9_]+)(?::|\s|$)/i);
  return prefix ? prefix[1] : msg.slice(0, 64);
}

export function humanizeToolError(rawError, context = {}) {
  const msg = String(rawError instanceof Error ? rawError.message : rawError || "").trim();
  const machineCode = extractMachineCode(msg);
  const pathMatch = msg.match(/:([^:\s]+)$/);
  const pathHint = context.path || (pathMatch ? pathMatch[1] : "");

  if (!msg) return { machineCode, humanMessage: "错误代码：" + machineCode };
  if (/[\u4e00-\u9fa5]/.test(msg) && !/^[a-z][a-z0-9_]+:/i.test(msg)) {
    return { machineCode, humanMessage: msg };
  }
  if (/file_already_exists|already exists|sha wasn't supplied/i.test(msg)) {
    return { machineCode, humanMessage: pathHint ? `目标文件「${pathHint}」已存在，需要以更新或删除方式处理。` : "目标文件已存在，无法重复创建，请改用更新或删除。" };
  }
  if (/github_read_failed_http_404|file_not_found/i.test(msg)) {
    return { machineCode, humanMessage: pathHint ? `在当前分支找不到文件「${pathHint}」，请确认文件路径或关联 PR。` : "在当前分支找不到指定文件，请确认文件路径或关联 PR。" };
  }
  if (/patch_match_count_0/i.test(msg)) {
    return { machineCode, humanMessage: pathHint ? `文件「${pathHint}」内容与预期不匹配，未能定位到要修改的片段。` : "目标文件内容已变化，未能定位到要修改的片段。" };
  }
  if (/patch_match_count_/i.test(msg)) {
    return { machineCode, humanMessage: pathHint ? `文件「${pathHint}」中存在多处相同片段，请缩小或补充修改上下文。` : "目标文件中存在多处相同片段，请明确修改位置。" };
  }
  if (/protected_branch_write_denied/i.test(msg)) {
    return { machineCode, humanMessage: "受保护分支禁止直接修改，所有改动必须在独立任务分支上发起 PR。" };
  }
  if (/branch_head_conflict|main_head_changed_before_branch_creation|branch_base_sha_mismatch/i.test(msg)) {
    return { machineCode, humanMessage: "远端分支刚发生更新导致提交冲突，请重试当前步骤。" };
  }
  if (/file_line_limit_exceeded/i.test(msg)) {
    return { machineCode, humanMessage: "代码文件超过了 500 行上限，请拆分为更小的模块后再提交。" };
  }
  if (/secret_pattern_detected/i.test(msg)) {
    return { machineCode, humanMessage: "检测到疑似密钥或敏感凭证内容，已拦截写入，请移除后重试。" };
  }
  if (/provider_timeout|provider_all_unavailable|provider_rate_limited|provider_upstream_http_|provider_invalid_/i.test(msg)) {
    return { machineCode, humanMessage: "模型服务暂时不可用或触发限流，请稍后重试或切换模型供应商。" };
  }
  if (/ci_failed:|ci_jobs_not_all_success|ci_run_timeout_or_not_found/i.test(msg)) {
    const urlMatch = msg.match(/https?:\/\/\S+/);
    const cleanUrl = urlMatch ? urlMatch[0].replace(/:(failure|cancelled|timed_out).*$/, "") : "";
    return { machineCode, humanMessage: cleanUrl ? `自动检查（CI）未通过，请查看详情：${cleanUrl}` : "自动检查（CI）未通过或等待超时，请检查改动内容。" };
  }
  if (/longdoc_acceptance_failed/i.test(msg)) {
    return { machineCode, humanMessage: "长文当前章节未通过完整性检查，已保留已写入的章节内容；请调整章节要求后重试。" };
  }
  if (/task_produced_no_file_changes|model_plan_empty|model_plan_iteration_limit/i.test(msg)) {
    return { machineCode, humanMessage: "未能生成有效的仓库文件改动，请补充更明确的目标文件或改动要求。" };
  }
  if (/github_installation_validation_failed|github_installation_access_denied|repository_not_allowlisted|github_app_/i.test(msg)) {
    return { machineCode, humanMessage: "当前仓库的 GitHub 授权未就绪或不在允许列表，请检查仓库授权设置。" };
  }
  if (/policy_denied|execution_context_required/i.test(msg)) {
    return { machineCode, humanMessage: "权限或执行上下文校验未通过，操作已拒绝。" };
  }
  if (/not mergeable|merge_conflict|pull request is not mergeable/i.test(msg)) {
    const detail = msg.replace(/^github_mcp_[^:]+:/i, "").trim();
    return { machineCode, humanMessage: `暂无法合并该 PR（${detail}），请先解决冲突或检查必需状态后重试。` };
  }
  if (/^github_mcp_(?:tool_failed|tool_error|pull_request_merge_failed):(.+)$/i.test(msg)) {
    const inner = msg.replace(/^github_mcp_[^:]+:/i, "").trim();
    if (/^[a-z][a-z0-9_.:-]+$/i.test(inner)) {
      return { machineCode, humanMessage: "错误代码：" + machineCode + "；详细原因已记录到审计日志。" };
    }
    return { machineCode, humanMessage: `操作失败：${inner}` };
  }
  if (/github_mcp_/i.test(msg)) {
    return { machineCode, humanMessage: "错误代码：" + machineCode + "；详细原因已记录到审计日志。" };
  }
  if (/^[a-z][a-z0-9_.:-]+$/i.test(msg)) {
    return { machineCode, humanMessage: "错误代码：" + machineCode + "；详细原因已记录到审计日志。" };
  }
  return { machineCode, humanMessage: msg };
}
