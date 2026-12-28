const MACHINE_CODE_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+){1,}\b/gi;
const MACHINE_ERROR_SUFFIX_RE = /(?:_error|_failed|_failure|_denied|_timeout|_not_found|_unavailable|_invalid|_mismatch|_required|_empty|_exceeded|_conflict|_not_allowlisted|_blocked|_no_patches_for_step|_http_\d{3})$/i;
function embeddedMachineCode(message) {
  return (String(message || "").match(MACHINE_CODE_RE) || []).find((value) => MACHINE_ERROR_SUFFIX_RE.test(value)) || "";
}

export function extractMachineCode(raw) {
  if (raw && typeof raw === "object" && typeof raw.code === "string" && /^[a-z][a-z0-9_]+$/i.test(raw.code.trim())) return raw.code.trim();
  const msg = String(raw instanceof Error ? raw.message : raw?.message ?? raw ?? "").trim();
  if (!msg) return "unknown_error";
  const embedded = embeddedMachineCode(msg);
  if (embedded) return embedded;
  const prefix = msg.match(/^([a-z][a-z0-9_]+)(?::|\s|$)/i);
  return prefix ? prefix[1] : "unknown_error";
}

export function isProviderError(raw) {
  const code = extractMachineCode(raw);
  const msg = String(raw instanceof Error ? raw.message : raw?.message ?? raw ?? "");
  return /^provider_/i.test(code) || /provider_(?:all_unavailable|timeout|network_error|rate_limited|http_\d{3}|first_token_timeout|upstream|invalid)/i.test(msg);
}

export function humanizeToolError(rawError, context = {}) {
  const msg = String(rawError instanceof Error ? rawError.message : rawError?.message ?? rawError ?? "").trim();
  const machineCode = extractMachineCode(rawError);
  const attemptCount = Number.isSafeInteger(rawError?.attemptCount) ? rawError.attemptCount
    : Number.isSafeInteger(context.attemptCount) ? context.attemptCount : 0;
  const pathMatch = msg.match(/:([^:\s]+)$/);
  const pathHint = context.path || (pathMatch ? pathMatch[1] : "");

  if (!msg) return { machineCode, humanMessage: "这一步没有返回错误详情，也没有确认执行成功。你的消息已保留，点重试可从失败步续跑。" };
  // Provider failures always map below, even when a caller wrapped the raw
  // composite string in Chinese prose; raw codes never pass through.
  if (isProviderError(rawError) || /provider_[a-z0-9_]+/i.test(msg)) {
    const retried = attemptCount > 0 ? `我已尝试 ${attemptCount} 次还是没接通，` : "";
    // Honest classification from the router's per-attempt record (or the
    // per-provider summary in detail): rate limit vs auth vs timeout vs
    // model unavailable, instead of one vague "稍后再发".
    const attempts = Array.isArray(rawError?.attempts) ? rawError.attempts : [];
    const buckets = { 限流: 0, 鉴权失败: 0, 超时: 0, 模型不可用: 0, 服务端错误: 0, 其他: 0 };
    for (const a of attempts) {
      if (a?.ok) continue;
      const code = String(a?.errorCode || "");
      if (a?.status === 429 || /rate_limit|1305/.test(code)) buckets.限流 += 1;
      else if (a?.status === 401 || a?.status === 403) buckets.鉴权失败 += 1;
      else if (/timeout/.test(code)) buckets.超时 += 1;
      else if ([400, 402, 404, 410, 422].includes(a?.status)) buckets.模型不可用 += 1;
      else if (a?.status >= 500) buckets.服务端错误 += 1;
      else buckets.其他 += 1;
    }
    const breakdown = Object.entries(buckets).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n} 次`).join("、");
    const detailText = breakdown ? `（${breakdown}）` : "";
    return { machineCode, humanMessage: `模型服务暂时不可用，${retried}${detailText}建议稍后再发一次；你这条消息已经保留，点重试即可重发。` };
  }
  if (/non_main_branch_required|placeholder_branch/i.test(msg)) return { machineCode, humanMessage: "目标分支不是真实的任务分支（可能是占位符），这次没有写入任何文件。任务分支由服务端生成并自动创建；再发一次你的要求，我会按一张全批审批卡执行。" };
  if (/branch not found|github_api_http_404.*branch|branch_not_found/i.test(msg)) return { machineCode, humanMessage: "目标任务分支在 GitHub 上不存在，文件没有写入。这不该由你处理：再发一次你的要求，服务端会先把任务分支建好并回读确认，再出卡执行写操作。" };
  if (/task_cancelled|turn_cancelled/i.test(machineCode)) return { machineCode, humanMessage: "这一轮已停止，请重新发送。" };
  if (/task_update_conflict/i.test(machineCode)) return { machineCode, humanMessage: "对话状态刚刚更新，请重新发送。" };
  if (/invalid_chat_turn_(?:transition|state)/i.test(msg)) return { machineCode, humanMessage: "这一轮的状态刚刚被另一条处理更新（可能重复发送或刷新），这次没有执行新操作。你的消息已保留，点重试即可从失败步续跑。" };
  if (/turn_id_required|turn_id_invalid/i.test(machineCode)) return { machineCode, humanMessage: "这条消息缺少有效的发送标识，未发送；请重新发送一次。" };
  if (/[\u4e00-\u9fa5]/.test(msg) && !/^[a-z][a-z0-9_]+:/i.test(msg) && !embeddedMachineCode(msg)) {
    return { machineCode, humanMessage: msg };
  }
  if (/model_returned_no_patches_for_step/i.test(msg)) {
    return { machineCode, humanMessage: "模型没有生成可应用的文件修改，任务尚未交付；没有文件被写入。请检查本步骤要求，补充目标文件和具体修改内容后重试。" };
  }
  if (/task_index_http_5\d\d|task_index_response_invalid/i.test(msg)) {
    return { machineCode, humanMessage: "任务历史索引暂时无法读取，任务记录没有被删除或清空。请稍后刷新；如果持续出现，请检查任务索引存储服务。" };
  }
  if (/audit_storage_http_5\d\d/i.test(msg)) {
    return { machineCode, humanMessage: "审计记录暂时无法写入，安全检查未通过，操作已停止；没有继续执行仓库副作用。请检查审计服务后重试。" };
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
  if (/step_timeout/i.test(msg)) {
    const switched = context.switched === true || rawError?.switched === true || /已尝试切换|已切换|switched/i.test(msg);
    return { machineCode, humanMessage: switched
      ? "当前模型步骤等待超过 60 秒，系统已尝试切换可用模型，但仍未完成；本步骤没有确认成功。请检查模型供应商状态后重试。"
      : "当前模型步骤等待超过 60 秒，尚未切换其他模型；本步骤没有确认成功。请检查模型供应商状态后重试。" };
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
    if (/http_403|resource_not_accessible|permission_denied/i.test(inner)) {
      return { machineCode, humanMessage: "GitHub 拒绝了这次仓库操作，当前步骤没有完成，也没有确认写入成功。请检查 GitHub App 是否获准访问目标仓库，以及当前账号是否具备所需权限，再重试。" };
    }
    if (/http_404|not_found|file_not_found/i.test(inner)) {
      return { machineCode, humanMessage: pathHint ? `GitHub 上找不到「${pathHint}」或关联资源，本次修改没有应用。请确认仓库、分支和文件路径后重试。` : "GitHub 上找不到目标资源，本次操作没有完成。请确认仓库、分支或 PR 编号后重试。" };
    }
    if (/http_5\d\d|rate_limit|timeout|temporarily_unavailable/i.test(inner)) {
      return { machineCode, humanMessage: "GitHub 服务暂时没有完成请求，本次步骤未能确认成功。请查看任务运行记录，等待服务恢复后重试。" };
    }
    return { machineCode, humanMessage: "GitHub 仓库操作未能完成，这一步没有确认写入成功。点重试可从失败步续跑；若反复失败，请确认目标仓库和分支后重新发送。" };
  }
  if (/github_mcp_/i.test(msg)) {
    return { machineCode, humanMessage: "GitHub 工具调用未能完成，这一步没有确认执行成功。点重试可从失败步续跑；若反复失败，请确认仓库授权后重新发送。" };
  }
  if (/^[a-z][a-z0-9_.:-]+$/i.test(msg)) {
    return { machineCode, humanMessage: "这一步没能完成，也没有确认执行成功。你的消息已保留，点重试可从失败步续跑。" };
  }
  const cleaned = msg.replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gi, "").replace(/[:：]\s*$/u, "").replace(/\s{2,}/g, " ").trim();
  const detail = /[\u3400-\u9fff]/u.test(cleaned) ? cleaned : "这一步没能完成，原因未分类";
  const guidance = /请|建议|重试|检查|确认/u.test(detail)
    ? ""
    : "。没有确认执行成功；你的消息已保留，点重试可从失败步续跑。";
  return { machineCode, humanMessage: detail + guidance };
}
