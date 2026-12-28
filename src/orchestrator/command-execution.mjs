import { createExecutionEnvelope } from "../contracts/v1/execution-context.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { humanizeToolError } from "./humanize-error.mjs";
import { executeWorkspaceTool } from "../workspace/executor.mjs";
import { appendTaskEvents, getTaskRecord } from "../workflow/task-store.mjs";
import { json } from "../shared/http.mjs";
import { batchHasDeploymentCommand, extractRollbackVersionId, isDeploymentCommand } from "./command-confirmation.mjs";
import { deployRuntimeManual, rollbackRuntimeManual } from "./deploy.mjs";
import { ensureWriteBranch, resolveWriteBranch } from "./branch-fallback.mjs";
import { EXPLICIT_WRITE_BATCH_SOURCE, uploadExplicitPatchBlob } from "./explicit-write-batch.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";
import { buildWriteReport, humanizeToolNamesInText, isFullSha } from "./write-report.mjs";

// Executes the whole approved batch exactly as shown on the approval card:
// every command, the patch blob, and the timeout are carried through, and
// the original tool_call_id is preserved so the summary row updates in place.
export async function executeConfirmedCommand({ env, user, repo, task, commands, patchBlobSha = null, fileWrites = null, source = null, callTool = undefined, timeoutMs = null, toolCallId = null, branch, provider, principal, executeWorkspace = executeWorkspaceTool, ensureWriteBranchImpl = ensureWriteBranch, deferReport = false }) {
  const batch = (Array.isArray(commands) ? commands : []).map((c) => String(c)).filter(Boolean);
  const command = batch.join(" && ");
  if (batchHasDeploymentCommand(batch) && (batch.length !== 1 || patchBlobSha)) {
    return { kind: "chat", status: 400, retryable: true, reply: "部署命令必须单独批准执行，不能与其它命令或 patch 混在同一批；本次未执行任何命令，请拆分后重试。" };
  }
  if (batch.length === 1 && isDeploymentCommand(batch[0])) {
    if (/\bwrangler\s+deploy\b/i.test(command)) {
      const response = await deployRuntimeManual(new Request("https://app.internal/api/runtime/deploy", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repo, ...(task?.status === "DELIVERED" && task?.mergeSha ? { taskId: task.taskId } : {}) }),
      }), env, user);
      const data = await response.json().catch(() => ({}));
      const link = data.runUrl ? "\n\n执行记录：" + data.runUrl : "";
      const deployReply = response.ok ? String(data.message || "部署请求已交由生产部署通道处理。") : humanizeToolError({ code: data.error, message: data.message || data.error || "" }, { repo }).humanMessage;
      return { kind: "chat", status: response.status, reply: deployReply + link, data };
    }
    const targetVersionId = extractRollbackVersionId(command);
    if (!targetVersionId) {
      let reply;
      try { reply = String(await provider?.complete?.([
        { role: "system", content: "用户要求回滚生产 Worker，但命令没有目标 Version ID。只询问目标 Version ID，并说明回滚会走生产部署通道；不要执行回滚。" },
        { role: "user", content: JSON.stringify({ command, repo }) },
      ], { timeoutMs: 30000 }) || "").trim(); }
      catch (error) { return { kind: "chat", status: 502, reply: humanizeToolError(error, { repo }).humanMessage }; }
      if (!reply) return { kind: "chat", status: 502, reply: "我没能确认回滚目标，请把目标 Version ID 发给我再试。" };
      return { kind: "clarify", status: 200, reply };
    }
    const response = await rollbackRuntimeManual(new Request("https://app.internal/api/runtime/rollback", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repo, targetVersionId, taskId: task?.taskId || null }),
    }), env, user);
    const data = await response.json().catch(() => ({}));
    const link = data.runUrl ? "\n\nGitHub Actions 运行记录：" + data.runUrl : "";
    return { kind: "chat", status: response.status, reply: String(data.message || data.error || "回滚请求已交由生产部署通道处理。") + link, data };
  }
  // Never ask the user to start a work task and never write on main: an
  // unbound batch runs on the auto code/task-<id> branch (the same branch
  // the approval card showed), created from main here when missing.
  branch = resolveWriteBranch({ boundBranch: branch, taskId: task.taskId });
  try {
    // Dependency order: the branch is created + read-back-confirmed
    // before the batch executes, bound or auto alike. A bound name
    // from a suspended turn may never have been created (13:13
    // retest); trusting it sent the write to a nonexistent branch.
    await ensureWriteBranchImpl({ env, repo, branch, task, ...(callTool ? { callTool } : {}) });
  } catch (error) {
    const humanized = humanizeToolError(error, { repo });
    return {
      kind: "chat", status: 502, retryable: true,
      reply: "任务分支「" + branch + "」准备失败，命令没有执行：" + humanized.humanMessage,
      execution: { ok: false, status: "blocked", error: humanized.machineCode, logs: [], run_id: null, run_url: null, changed_paths: [], branch },
    };
  }
  // Explicit write batch: only now, after approval, materialize the file
  // writes as a new-file patch and upload it through the signed blob
  // channel; before approval no repository object was written. The batch
  // then runs through the existing patch_blob_sha execution chain.
  if (Array.isArray(fileWrites) && fileWrites.length) {
    if (patchBlobSha) {
      return { kind: "chat", status: 400, retryable: true, reply: "这一批同时带了文件写入和 patch_blob_sha，无法确定要应用哪份改动；本次未执行任何命令。", execution: { ok: false, status: "blocked", error: "file_writes_patch_blob_conflict", logs: [], run_id: null, run_url: null, changed_paths: [], branch } };
    }
    try {
      patchBlobSha = await uploadExplicitPatchBlob({ env, user, repo, task, fileWrites, ...(callTool ? { callTool } : {}) });
    } catch (error) {
      const humanized = humanizeToolError(error, { repo });
      return { kind: "chat", status: 502, retryable: true, reply: "文件改动准备失败，命令没有执行：" + humanized.humanMessage, execution: { ok: false, status: "blocked", error: humanized.machineCode, logs: [], run_id: null, run_url: null, changed_paths: [], branch } };
    }
  }
  const commandPrincipal = {
    ...principal,
    capabilitySet: [...new Set([...(Array.isArray(principal.capabilitySet) ? principal.capabilitySet : []), "workspace:exec"])],
  };
  const resourceScope = { tenantId: user.userId, projectId: repo, resourceId: task.taskId, repo, ref: branch, taskId: task.taskId };
  const executionContext = createExecutionEnvelope({
    principal: commandPrincipal, repo, ref: branch, taskId: task.taskId, operation: "workspace.exec",
    authorization: { capabilitySet: commandPrincipal.capabilitySet, resourceScope },
    control: { deadline: new Date(Date.now() + 300000).toISOString(), budget: {}, idempotencyKey: "cmd-" + crypto.randomUUID() },
    evidence: { traceId: crypto.randomUUID(), eventId: crypto.randomUUID(), evidenceRefs: [] },
  });
  let execution;
  try {
    execution = await executeWorkspace({
      env, principal: commandPrincipal, task: { ...task, repo, branch, ref: branch, executionContext },
      toolName: "workspace_exec",
      args: { commands: batch, ...(patchBlobSha ? { patch_blob_sha: patchBlobSha } : {}), ...(Number.isFinite(timeoutMs) ? { timeout_ms: timeoutMs } : {}) },
      agentProvider: "user",
      toolCallId: toolCallId || "cmd-" + crypto.randomUUID(),
    });
  } catch (error) {
    const humanized = humanizeToolError(error, { repo });
    return {
      kind: "chat", status: /policy_denied|workspace_command_denied|command_not_allowed/i.test(humanized.machineCode) ? 403 : 400,
      reply: humanized.humanMessage,
      execution: { ok: false, status: "blocked", error: humanized.machineCode, logs: [], run_id: null, run_url: null, changed_paths: [] },
    };
  }
  const output = (execution.logs || []).map((line) => redactAllSecrets(String(line), env)).join("\n").trim();
  const link = execution.run_url ? "\n\n执行记录：" + execution.run_url : "";
  const afterSha = execution.after_sha || execution.afterSha || null;
  const beforeSha = execution.before_sha || execution.beforeSha || null;
  const changedPaths = (Array.isArray(execution.changed_paths) ? execution.changed_paths : Array.isArray(execution.changedPaths) ? execution.changedPaths : []).map(String).filter(Boolean);
  const writePaths = (Array.isArray(fileWrites) ? fileWrites : []).map((w) => w?.path).filter(Boolean);
  const landedPaths = [...new Set([...changedPaths, ...writePaths])];
  const isWriteBatch = Boolean(landedPaths.length || patchBlobSha || source === EXPLICIT_WRITE_BATCH_SOURCE);
  // Invariant 1/4/7: a landed write is reported deterministically
  // from server evidence (branch/files/full SHA/readback) on every
  // path — template, model-approved, deferred report round alike.
  // The old model-narration path that was merely *asked* to include
  // the SHA is deleted; it dropped the SHA in the 14:xx retest.
  let readback = null;
  if (execution.ok && isWriteBatch) {
    readback = await readbackLandedWrite({ env, user, repo, task, branch, afterSha, paths: landedPaths, fileWrites, callTool });
  }
  const committedReport = execution.ok && isWriteBatch
    ? buildWriteReport({ branch, files: landedPaths, commitSha: afterSha, readback, commands: batch })
    : null;
  let summarized = !committedReport && !deferReport && provider?.complete ? String(await provider.complete([
    { role: "system", content: "用一两句自然中文向用户说明命令执行结果和判断。不要贴原始终端输出或大段日志（完整日志已收进折叠摘要里），不要提内部工具名。" },
    { role: "user", content: JSON.stringify({ repo, branch, commands: batch, ok: Boolean(execution.ok), status: execution.status, error: execution.error || null, outputPreview: output.slice(0, 1200) }) },
  ], { timeoutMs: 20000 }).catch(() => "")).trim() : "";
  summarized = humanizeToolNamesInText(summarized);
  const fallback = execution.ok
    ? "命令已经在分支「" + branch + "」跑完了" + (isFullSha(afterSha) ? "，最新提交 SHA：" + afterSha : "") + "，完整日志收在上面的折叠摘要里。"
    : "这条命令没跑成功：" + humanizeToolError(execution.error || execution.status || "unknown_error", { repo }).humanMessage + "（分支「" + branch + "」" + (isFullSha(afterSha) ? "，最新提交 SHA：" + afterSha : "") + "），详细日志收在上面的折叠摘要里。";
  const reply = committedReport || summarized || fallback;
  return { kind: "chat", status: execution.ok ? 200 : 502, reply: reply + link, patchBlobSha, execution: { ...execution, branch, before_sha: beforeSha, after_sha: afterSha, changed_paths: changedPaths, ...(readback ? { verified: readback.verified, verification: readback.summary, readback } : {}), ...(patchBlobSha ? { patch_blob_sha: patchBlobSha } : {}) } };
}

// Real readback for a landed workspace write: branch head must equal
// the execution after_sha and every landed file must read back on
// that branch (content-checked for explicit file writes). Failure
// is reported as 未通过, never dressed up as success.
async function readbackLandedWrite({ env, user, repo, task, branch, afterSha, paths, fileWrites, callTool }) {
  const call = callTool || callGithubMcpTool;
  const scope = { user, task: { ...task, repo }, repo, authorizedRepos: new Set([repo]) };
  const parse = (result) => {
    if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
    const text = result?.content?.find((item) => item?.type === "text")?.text;
    if (typeof text === "string") { try { return JSON.parse(text); } catch { return { text }; } }
    return result ?? null;
  };
  try {
    const head = parse(await call(env, "get_branch", { repo, branch }, scope));
    const headSha = String(head?.commit?.sha || head?.head_sha || "");
    if (!isFullSha(headSha)) return { verified: false, summary: "回读验证未通过：分支 " + branch + " 未读到完整 head SHA。" };
    if (isFullSha(afterSha) && headSha !== afterSha) {
      return { verified: false, summary: "回读验证未通过：分支 " + branch + " 的 head " + headSha + " 与执行结果 " + afterSha + " 不一致。" };
    }
    const expected = new Map((Array.isArray(fileWrites) ? fileWrites : []).filter((w) => w?.path).map((w) => [w.path, String(w.content ?? "")]));
    for (const path of paths.slice(0, 20)) {
      const file = parse(await call(env, "get_file", { repo, path, branch }, scope));
      const text = typeof file?.content === "string" ? file.content : (typeof file?.text === "string" ? file.text : "");
      if (!text && !file?.sha) return { verified: false, summary: "回读验证未通过：分支 " + branch + " 上读不到文件 " + path + "。" };
      const want = expected.get(path);
      if (want && !text.includes(want.replace(/\n$/, ""))) {
        return { verified: false, summary: "回读验证未通过：分支 " + branch + " 上的文件 " + path + " 与写入内容不一致。" };
      }
    }
    return { verified: true, summary: "回读验证通过：分支 " + branch + " 的 head 与提交 SHA 一致" + (paths.length ? "，文件 " + paths.join("、") + " 已确认在该分支上" : "") + "。", headSha };
  } catch (error) {
    return { verified: false, summary: "回读验证未通过：" + humanizeToolError(error, { repo }).humanMessage };
  }
}

export function deterministicCommitReport({ branch, beforeSha, afterSha, writePaths = [], changedPaths = [], commands = [], ok = false, readback = null } = {}) {
  const paths = [...new Set([...changedPaths, ...writePaths].filter(Boolean))];
  if (!ok || !paths.length || !afterSha || !beforeSha || afterSha === beforeSha) return null;
  return buildWriteReport({ branch, files: paths, commitSha: afterSha, readback, commands });
}

export async function handleConfirmedChatCommand({
  env, user, repo, task, conversationThread = task, commands, patchBlobSha = null, fileWrites = null, source = null, callTool = undefined, timeoutMs = null, toolCallId = null, branch, provider, principal, boundPayload, persist, executeWorkspace, ensureWriteBranchImpl,
}) {
  const batch = (Array.isArray(commands) ? commands : []).map((c) => String(c)).filter(Boolean);
  const result = await executeConfirmedCommand({ env, user, repo, task, commands: batch, patchBlobSha, fileWrites, source, callTool, timeoutMs, toolCallId, branch, provider, principal, executeWorkspace, ...(ensureWriteBranchImpl ? { ensureWriteBranchImpl } : {}) });
  patchBlobSha = result.patchBlobSha || patchBlobSha;
  const refreshedThread = conversationThread?.taskId
    ? await getTaskRecord(env, user.userId, repo, conversationThread.taskId).catch(() => conversationThread)
    : conversationThread;
  const saved = await persist({ reply: result.reply, kind: result.kind, thread: refreshedThread });
  const exec = result.execution;
  const outputLines = exec && Array.isArray(exec.logs)
    ? exec.logs.flatMap((line) => redactAllSecrets(String(line), env).split(/\r?\n/)).filter((l) => l.length > 0).slice(-200)
    : [];
  const targetEventTask = saved || refreshedThread || task;
  if (exec && targetEventTask?.taskId && targetEventTask.taskId !== task?.taskId) {
    const callId = exec.tool_call_id || ("cmd-" + crypto.randomUUID().slice(0, 8));
    await appendTaskEvents(env, targetEventTask, [
      { type: "exec.started", data: { toolCallId: callId, branch: branch || "", commands: batch, ...(patchBlobSha ? { patch_blob_sha: patchBlobSha } : {}) } },
      ...batch.map((cmd, index) => ({ type: "command.started", data: { toolCallId: callId, index, command: cmd } })),
      ...(outputLines.length ? [{ type: "output", data: { toolCallId: callId, index: 0, stream: "stdout", lines: outputLines } }] : []),
      ...batch.map((cmd, index) => ({ type: "command.finished", data: { toolCallId: callId, index, command: cmd, exitCode: exec.ok ? 0 : 1 } })),
      { type: "exec.finished", data: { toolCallId: callId, status: exec.status || (exec.ok ? "completed" : "failed"), runUrl: exec.run_url || null, durationMs: exec.duration_ms ?? null, ...(Number.isFinite(exec.dispatch_ms) ? { dispatch_ms: exec.dispatch_ms } : {}), ...(Number.isFinite(exec.runner_ms) ? { runner_ms: exec.runner_ms } : {}), ...(Number.isFinite(exec.return_ms) ? { return_ms: exec.return_ms } : {}), before_sha: exec.before_sha || null, afterSha: exec.after_sha || null, changedPaths: exec.changed_paths || [] } },
    ]);
  }
  return json({
    kind: result.kind, ok: result.status < 400, execStatus: result.status || 200, retryable: Boolean(result.retryable), reply: result.reply, pendingAction: null, pendingActionCleared: true,
    ...(exec ? { hasEvents: true, commandExecution: {
      status: exec.status, runId: exec.run_id,
      runUrl: exec.run_url, changedPaths: exec.changed_paths || [],
      output: outputLines.join("\n"),
    } } : {}),
    ...boundPayload,
    ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: Boolean(exec) } : {}),
  });
}
