import { createExecutionEnvelope } from "../contracts/v1/execution-context.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { humanizeToolError } from "./humanize-error.mjs";
import { executeWorkspaceTool } from "../workspace/executor.mjs";
import { batchHasDeploymentCommand, extractRollbackVersionId, isDeploymentCommand } from "./command-confirmation.mjs";
import { deployRuntimeManual, rollbackRuntimeManual } from "./deploy.mjs";
import { ensureWriteBranch, resolveWriteBranch } from "./branch-fallback.mjs";
import { EXPLICIT_WRITE_BATCH_SOURCE, uploadExplicitPatchBlob } from "./explicit-write-batch.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";
import { buildFailureReport, buildWriteReport, humanizeToolNamesInText, isFullSha } from "./write-report.mjs";

// Executes the whole approved batch exactly as shown on the approval card:
// every command, the patch blob, and the timeout are carried through, and
// the original tool_call_id is preserved so the summary row updates in place.
export async function executeConfirmedCommand({ env, user, repo, task, commands, patchBlobSha = null, fileWrites = null, source = null, callTool = undefined, timeoutMs = null, toolCallId = null, branch, provider, principal, executeWorkspace = executeWorkspaceTool, ensureWriteBranchImpl = ensureWriteBranch, deferReport = false }) {
  const batch = (Array.isArray(commands) ? commands : []).map((c) => String(c)).filter(Boolean);
  const command = batch.join(" && ");
  if (batchHasDeploymentCommand(batch) && (batch.length !== 1 || patchBlobSha)) {
    return { kind: "chat", status: 400, retryable: true, reply: buildFailureReport({ what: "这次没有执行：部署要单独确认，不能和其它改动放在同一批。", repoChanged: false, next: "把部署单独发一次，我会单独出一张卡。" }) };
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
      reply: buildFailureReport({ what: "这次没有执行：保存改动的位置还没准备好。" + humanized.humanMessage, repoChanged: false, next: "再点一次批准，我会重新准备；如果还是不行，把要求再发一次。" }),
      execution: { ok: false, status: "blocked", error: humanized.machineCode, logs: [], run_id: null, run_url: null, changed_paths: [], branch },
    };
  }
  // Explicit write batch: only now, after approval, materialize the file
  // writes as a new-file patch and upload it through the signed blob
  // channel; before approval no repository object was written. The batch
  // then runs through the existing patch_blob_sha execution chain.
  if (Array.isArray(fileWrites) && fileWrites.length) {
    if (patchBlobSha) {
      return { kind: "chat", status: 400, retryable: true, reply: buildFailureReport({ what: "这次没有执行：这一批同时带了两份不同的改动，我没法确定要用哪一份。", repoChanged: false, next: "重新发一次，只保留要用的那一份改动。" }), execution: { ok: false, status: "blocked", error: "file_writes_patch_blob_conflict", logs: [], run_id: null, run_url: null, changed_paths: [], branch } };
    }
    try {
      patchBlobSha = await uploadExplicitPatchBlob({ env, user, repo, task, fileWrites, ...(callTool ? { callTool } : {}) });
    } catch (error) {
      const humanized = humanizeToolError(error, { repo });
      return { kind: "chat", status: 502, retryable: true, reply: buildFailureReport({ what: "这次没有执行：文件改动还没准备好。" + humanized.humanMessage, repoChanged: false, next: "再点一次批准，我会重新准备；如果还是不行，把要求再发一次。" }), execution: { ok: false, status: "blocked", error: humanized.machineCode, logs: [], run_id: null, run_url: null, changed_paths: [], branch } };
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
    ? "已经做完了。细节都在上面的记录里，需要我接着往下看的话，直接说一声。"
    : buildFailureReport({
        what: "这一步没做成：" + humanizeToolError(execution.error || execution.status || "unknown_error", { repo }).humanMessage,
        repoChanged: changedPaths.length ? true : false,
        next: "点重试，我会从这一步接着来；如果还是不行，把要求换个说法再发一次。",
      });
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
    if (!isFullSha(headSha)) return { verified: false, summary: "重新打开检查时，没能确认保存位置的最新状态。" };
    if (isFullSha(afterSha) && headSha !== afterSha) {
      return { verified: false, summary: "重新打开检查时，保存位置的最新状态和这次提交对不上。" };
    }
    const expected = new Map((Array.isArray(fileWrites) ? fileWrites : []).filter((w) => w?.path).map((w) => [w.path, String(w.content ?? "")]));
    for (const path of paths.slice(0, 20)) {
      const file = parse(await call(env, "get_file", { repo, path, branch }, scope));
      const text = typeof file?.content === "string" ? file.content : (typeof file?.text === "string" ? file.text : "");
      if (!text && !file?.sha) return { verified: false, summary: "重新打开检查时，读不到文件 " + path + "。" };
      const want = expected.get(path);
      if (want && !text.includes(want.replace(/\n$/, ""))) {
        return { verified: false, summary: "重新打开检查时，文件 " + path + " 的内容和写入的不一致。" };
      }
    }
    return { verified: true, summary: "重新打开确认过" + (paths.length ? "，文件 " + paths.join("、") + " 在，内容也对得上" : "，状态对得上") + "。", headSha };
  } catch (error) {
    return { verified: false, summary: "重新打开检查时出了问题，没能确认结果。" };
  }
}

export function deterministicCommitReport({ branch, beforeSha, afterSha, writePaths = [], changedPaths = [], commands = [], ok = false, readback = null } = {}) {
  const paths = [...new Set([...changedPaths, ...writePaths].filter(Boolean))];
  if (!ok || !paths.length || !afterSha || !beforeSha || afterSha === beforeSha) return null;
  return buildWriteReport({ branch, files: paths, commitSha: afterSha, readback, commands });
}
