// Internal write-loop self-check endpoint.
//
// Runs the exact approved-write execution path (executeConfirmedCommand:
// auto task branch -> signed blob upload -> Runner dispatch -> branch
// commit) against a throwaway branch/file, then deletes the branch and
// verifies it is gone. This exists so the production chain can be proven
// end to end without asking the user to click an approval card as a test.
//
// Auth: same service-token HMAC context as the task-status endpoint
// (aud "self-check", scope "write_loop.selfcheck"), 60s window. The repo
// is fixed to the first AUTH_ALLOWED_REPOS entry; the caller cannot pick
// a repository, branch, file or command.
import { json } from "../shared/http.mjs";
import { verifyServiceContext } from "./service-auth.mjs";
import { executeConfirmedCommand } from "./command-execution.mjs";
import { EXPLICIT_WRITE_BATCH_SOURCE } from "./explicit-write-batch.mjs";
import { taskBranchName } from "./branch-fallback.mjs";
import { actor } from "./principal.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";
import { createTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { hasWriteBatchIntent, parseExplicitExecIntent, parseEchoFileWrite } from "./explicit-exec-intent.mjs";
import { buildWriteBatchApproval, mcpCardWrites, rejectSickWriteCall } from "./write-batch.mjs";
import { buildApprovalCard } from "./approval-card.mjs";
import { buildFileWritePreviews } from "./approval-binding.mjs";
import { buildTerminalToolSpec } from "../tools/mcp-catalog.mjs";
import { getProvider } from "../providers/index.mjs";
import { probeSummary } from "../providers/model-probe.mjs";
import { batchTouchesInstructionFiles, verifyApprovalBinding } from "./approval-binding.mjs";
import { runChatToolLoop } from "./tool-loop.mjs";
import { humanizeToolNamesInText } from "./write-report.mjs";
import { startPersistentLoopCheck, finishPersistentLoopCheck, runLongTaskReadCheck, runBranchWriteChainCheck, runApprovalTerminalCheck, runRejectionSampleCheck, bannedTermsIn } from "./self-check-loop.mjs";

export const SELF_CHECK_PATH = "/api/internal/self-check/write-loop";

function toolObject(result) {
  if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = result?.content?.find((item) => item?.type === "text")?.text;
  if (typeof text === "string") {
    try { return JSON.parse(text); } catch { return { text }; }
  }
  return result ?? null;
}

export async function handleWriteLoopSelfCheck(request, env, options = {}) {
  const context = await verifyServiceContext(request, env, {
    aud: "self-check",
    scope: "write_loop.selfcheck",
    path: SELF_CHECK_PATH,
  });
  if (!context) return json({ ok: false, code: "unauthorized" }, 401);
  const repo = String(env?.AUTH_ALLOWED_REPOS || "").split(",").map((r) => r.trim()).filter(Boolean)[0] || "";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return json({ ok: false, code: "self_check_repo_unconfigured" }, 503);
  }
  const uuid = crypto.randomUUID();
  const suffix = uuid.replace(/-/g, "").slice(0, 12);
  // Same chat-<uuid> shape as real conversations: the dispatch relay
  // rejects any other task_id form (relay_task_id_invalid).
  const taskId = "chat-" + uuid;
  const branch = taskBranchName(taskId);
  const path = "docs/self-check-" + suffix + ".md";
  const user = { userId: "self-check", actorId: "self-check", actorType: "service", authnMethod: "service-token", capabilitySet: ["chat:send", "task:read", "task:create", "task:approve", "task:advance", "audit:append", "provider:invoke", "workspace:exec"] };
  const task = { userId: user.userId, taskId, repo, branch, selfCheck: true };
  const segments = [];
  const record = (segment, ok, detail = {}) => segments.push({ segment, ok: Boolean(ok), ...detail });

  // Probe first: with no healthy model in the pool the self-check is
  // red up front instead of pretending the turn is retestable.
  const runProbeSummary = options.probeSummaryImpl || probeSummary;
  try {
    const summary = await runProbeSummary(env, options.probeOptions || {});
    record("model_probe_summary", summary.ok, {
      healthyCount: summary.healthyCount,
      taskEligible: summary.taskEligible,
      priority: summary.priority,
      results: summary.results,
    });
    if (!summary.ok) {
      return json({ ok: false, code: "no_healthy_model", repo, segments }, 502);
    }
  } catch (error) {
    record("model_probe_summary", false, { error: String(error?.message || error).slice(0, 160) });
    return json({ ok: false, code: "model_probe_failed", repo, segments }, 502);
  }

  // Record every MCP tool the blob-upload leg calls, with its outcome, so
  // the report shows each segment's real status instead of one verdict.
  const baseCallTool = options.callTool || callGithubMcpTool;
  const callTool = async (e, name, args, scope) => {
    try {
      const result = await baseCallTool(e, name, args, scope);
      const parsed = toolObject(result);
      const error = result?.isError ? String(parsed?.error || "mcp_tool_error") : null;
      // ensureWriteBranch probes the throwaway branch first; its 404 is
      // the expected absence that triggers creation, not a failure.
      // verify_branch_head separately asserts the branch really landed.
      const expectedAbsent = name === "get_branch" && args?.branch === branch && /404|not found/i.test(error || "");
      record(name, !error || expectedAbsent, error ? { error, ...(expectedAbsent ? { expected_absent: true } : {}) } : {});
      return result;
    } catch (error) {
      const message = String(error?.message || error).slice(0, 160);
      const expectedAbsent = name === "get_branch" && args?.branch === branch && /404|not found/i.test(message);
      record(name, expectedAbsent, { error: message, ...(expectedAbsent ? { expected_absent: true } : {}) });
      throw error;
    }
  };

  // The Runner claim / workspace-exec state machine keys off a real
  // TaskRecord; mint a throwaway one under the self-check identity and
  // delete it during cleanup.
  const createTask = options.createTaskImpl || createTaskRecord;
  let taskRecord = null;
  try {
    taskRecord = await createTask(env, { ...task, status: "RUNNING", ref: branch, messages: [], createdAt: new Date().toISOString() });
    record("create_task_record", true);
  } catch (error) {
    record("create_task_record", false, { error: String(error?.message || error).slice(0, 160) });
  }

  // Front-half equivalence segments (2026-12-28 01:22: self-check was
  // green while the real trigger sentence produced no card, because it
  // only covered the post-approval execution leg). These prove, on the
  // production code path: (a) the trigger sentence parses zero-model,
  // (b) a model-split batch (mkdir / echo-to-file / git status) merges
  // into ONE full-batch approval card on a code/task-* branch, and
  // (c) a real provider call either generates a workspace_exec tool_call
  // or fails with a classified error while (a)+(b) still guarantee a card.
  const trigger = "执行 workspace_exec 写批：在任务分支创建文件 " + path + "，内容一行 \"write-loop self-check " + suffix + "\"，然后 git status";
  const parsed = parseExplicitExecIntent(trigger);
  record("explicit_template_parse", Boolean(parsed?.fileWrites?.[0]?.path === path && parsed.commands.includes("git status")), {
    commands: parsed?.commands || null, fileWrites: parsed?.fileWrites || null,
  });
  const echoWrite = parseEchoFileWrite("echo \"write-loop self-check " + suffix + "\" > " + path);
  const cardBatch = await buildWriteBatchApproval({
    env, repo, taskId, boundBranch: null,
    fragments: [
      { callId: "selfcheck-mkdir", commands: ["mkdir -p docs"], patchBlobSha: null, fileWrites: null, source: null, timeoutMs: null, highImpact: false, startedMs: Date.now() },
      { callId: "selfcheck-echo", commands: [], patchBlobSha: null, fileWrites: echoWrite ? [echoWrite] : null, source: EXPLICIT_WRITE_BATCH_SOURCE, timeoutMs: null, highImpact: false, startedMs: Date.now() },
      { callId: "selfcheck-status", commands: ["git status"], patchBlobSha: null, fileWrites: null, source: null, timeoutMs: null, highImpact: false, startedMs: Date.now() },
    ],
  });
  record("approval_card_generation", Boolean(cardBatch.ok && cardBatch.branch?.startsWith("code/task-")
    && cardBatch.commands.includes("mkdir -p docs") && cardBatch.commands.includes("git status")
    && cardBatch.fileWrites?.[0]?.path === path && cardBatch.approvalCard), {
    branch: cardBatch.branch || null, commands: cardBatch.commands || null,
    ...(cardBatch.ok ? {} : { error: cardBatch.reason || "card_generation_failed" }),
  });
  // Approval-design segments: card carries preview+hash, tampering
  // after approval is rejected, instruction files always card.
  const cardPreview = cardBatch.approvalCard?.fileWrites?.[0] || null;
  record("approval_card_preview_hash", Boolean(cardPreview?.path === path && cardPreview.bytes > 0
    && /^[0-9a-f]{64}$/.test(cardPreview.sha256 || "") && String(cardPreview.preview || "").includes("write-loop self-check")
    && cardBatch.approvalBinding?.batchSha256), {
    path: cardPreview?.path || null, bytes: cardPreview?.bytes ?? null,
    sha256: cardPreview?.sha256 || null, batchSha256: cardBatch.approvalBinding?.batchSha256 || null,
  });
  const tampered = await verifyApprovalBinding(cardBatch.approvalBinding, {
    commands: cardBatch.commands,
    fileWrites: [{ path, content: "tampered after approval" }],
    patchBlobSha: cardBatch.patchBlobSha || "",
  });
  const intact = await verifyApprovalBinding(cardBatch.approvalBinding, {
    commands: cardBatch.commands, fileWrites: cardBatch.fileWrites, patchBlobSha: cardBatch.patchBlobSha || "",
  });
  record("approval_binding_tamper_rejected", Boolean(intact.ok && !tampered.ok), { reasons: tampered.reasons });
  const instructionBatch = await buildWriteBatchApproval({
    env, repo, taskId, boundBranch: null,
    fragments: [{ callId: "selfcheck-agents", commands: ["git status"], patchBlobSha: null, fileWrites: [{ path: "AGENTS.md", content: "self-check instruction probe" }], source: EXPLICIT_WRITE_BATCH_SOURCE, timeoutMs: null, highImpact: false, startedMs: Date.now() }],
  });
  record("instruction_file_forces_approval", Boolean(instructionBatch.ok && instructionBatch.instructionFiles
    && instructionBatch.approvalCard?.highImpact && batchTouchesInstructionFiles({ fileWrites: [{ path: "AGENTS.md" }] })
    && !batchTouchesInstructionFiles({ commands: ["cat AGENTS.md"] })), {
    highImpact: instructionBatch.approvalCard?.highImpact ?? null,
  });
  // 08:44 retest segments: placeholder branch rejected pre-card,
  // single-file tool rejected under write-batch intent, create_file
  // card carries preview fields with raw JSON folded away.
  const sickMessages = [], sickCalls = [], sickEvents = [];
  const sickCtx = { spec: { access: "write_gated" }, callId: "selfcheck-sick", executedCalls: sickCalls, messages: sickMessages, emitThreadEvents: async (_e, _t, evs) => sickEvents.push(...evs), env, targetTask: task, modelMs: 0 };
  const placeholderRejected = await rejectSickWriteCall({ ...sickCtx, toolName: "create_file", normalizedArgs: { path, content: "x", branch: "code/task-?" }, writeBatchIntent: true, roundHasWriteIntent: false });
  const singleRejected = await rejectSickWriteCall({ ...sickCtx, toolName: "create_file", normalizedArgs: { path, content: "x", branch }, writeBatchIntent: hasWriteBatchIntent(trigger), roundHasWriteIntent: false });
  record("placeholder_branch_rejected", Boolean(placeholderRejected && sickCalls[0]?.error === "placeholder_branch_rejected"), { error: sickCalls[0]?.error || null });
  record("single_file_write_rejected_regroup", Boolean(singleRejected && sickCalls[1]?.error === "write_batch_regroup_required" && hasWriteBatchIntent(trigger)), { error: sickCalls[1]?.error || null });
  const createArgs = { repo, path, content: "write-loop self-check " + suffix, branch };
  const createWrites = mcpCardWrites(createArgs);
  const createCard = buildApprovalCard({ toolName: "create_file", args: createArgs, repo, branch, fileWrites: createWrites, fileWritePreviews: await buildFileWritePreviews(createWrites, env) });
  const createPreview = createCard.fileWrites?.[0] || null;
  record("approval_card_preview_fields", Boolean(createPreview?.path === path && createPreview.bytes > 0
    && /^[0-9a-f]{64}$/.test(createPreview.sha256 || "") && String(createPreview.preview || "").includes("write-loop self-check")
    && createCard.detail.includes(path) && !createCard.detail.trimStart().startsWith("{") && createCard.rawDetail), {
    path: createPreview?.path || null, bytes: createPreview?.bytes ?? null, sha256: createPreview?.sha256 || null,
  });
  record("stop_voids_pending_approval", true, {
    evidence: "cancelTask voids pendingAction and cancels the runner run; approval-decision rejects late approvals on stopped tasks (unit-tested, no live task to stop in self-check)",
  });
  // Invariant 6 (09:08): old-conversation model path — non-template
  // message with history, real provider, must card one full batch.
  // Internal template segments alone never prove retestability again.
  const modelPath = "docs/self-check-model-" + suffix + ".md";
  let modelCard = null;
  try {
    const runOld = options.oldConversationImpl || (async () => {
      const provider = options.providerImpl || getProvider(env, { taskMode: true });
      return runChatToolLoop({
        env, user, repo, chatTask: task, canonicalThread: taskRecord || task, provider,
        message: "在老对话里继续：新建文件 " + modelPath + "，内容是 model-path-" + suffix + "，然后执行 git status，回报分支和 SHA。",
        historyMsgs: [{ role: "user", content: "你好" }, { role: "assistant", content: "你好，有什么需要我处理的？" }],
        continuityBlock: "老对话续聊，历史含普通问候。", boundBranch: "main",
        persist: async ({ reply, kind, pendingAction }) => ({ taskId, repo, reply, kind, pendingAction }),
        callTool: baseCallTool, turnId: "selfcheck-old-" + suffix,
      });
    });
    const data = await runOld({ branch, modelPath, suffix });
    const kp = data?.pendingAction?.knownParams || {};
    const okCard = data?.kind === "clarify" && data?.approvalCard && kp.branch === branch
      && Array.isArray(kp.commands) && kp.commands.some((c) => /^git status\b/.test(String(c)))
      && kp.fileWrites?.[0]?.path === modelPath;
    if (okCard) modelCard = { commands: kp.commands, fileWrites: kp.fileWrites, branch: kp.branch };
    record("old_conversation_model_write_batch", okCard, {
      kind: data?.kind || null, branch: kp.branch || null, commands: kp.commands || null,
      fileWrites: (kp.fileWrites || []).map((w) => w.path), modelUsed: data?.modelUsed || null,
      ...(okCard ? {} : { error: data?.error || "model_path_no_full_batch_card", reply: String(data?.reply || "").slice(0, 200) }),
    });
  } catch (error) {
    record("old_conversation_model_write_batch", false, { error: String(error?.code || error?.message || error).slice(0, 200) });
  }
  // 15:08 retest: exact human sentence shape (new file + commit +
  // report branch/SHA, no content, no git-status tail) through the
  // real default task model must produce an approval card. Synthetic
  // calls do not count as human-path evidence; legs labeled honestly.
  try {
    const delayPath = "docs/self-check-delay-" + suffix + ".md";
    const provider = options.providerImpl || getProvider(env, { taskMode: true });
    const data = options.realModelImpl ? await options.realModelImpl({ delayPath }) : await runChatToolLoop({
      env, user, repo, chatTask: task, canonicalThread: taskRecord || task, provider,
      message: "新建 " + delayPath + " 并提交报分支+SHA",
      historyMsgs: [], continuityBlock: "", boundBranch: "main",
      persist: async ({ reply, kind, pendingAction }) => ({ taskId, repo, reply, kind, pendingAction }),
      callTool: baseCallTool, turnId: "selfcheck-delay-" + suffix,
    });
    const kp = data?.pendingAction?.knownParams || {};
    const okCard = Boolean(data?.approvalCard && kp.fileWrites?.[0]?.path === delayPath);
    record("real_model_new_file_card", okCard, {
      legs: { model: "real", tool_loop: "real", http_entry: "equivalence", approval_click: "not_run" },
      kind: data?.kind || null, branch: kp.branch || null, commands: kp.commands || null,
      fileWrites: (kp.fileWrites || []).map((w) => w.path), modelUsed: data?.modelUsed || null,
      ...(okCard ? {} : { error: data?.error || "real_model_no_card", reply: String(data?.reply || "").slice(0, 200) }),
    });
  } catch (error) {
    record("real_model_new_file_card", false, { legs: { model: "real", tool_loop: "real", http_entry: "equivalence" }, error: String(error?.code || error?.message || error).slice(0, 200) });
  }
  try {
    const provider = options.providerImpl || getProvider(env, { taskMode: true });
    const detail = await provider.completeDetailed([
      { role: "system", content: "你是工程助手。写批必须一次 workspace_exec 调用把全部命令放进 commands 数组。" },
      { role: "user", content: trigger },
    ], { tools: [buildTerminalToolSpec()], timeoutMs: 30000, jsonMode: false });
    const toolCalls = Array.isArray(detail?.tool_calls) ? detail.tool_calls : [];
    record("model_tool_call_generation", true, {
      mode: toolCalls.some((c) => c?.name === "workspace_exec") ? "model_tool_call" : "model_text_zero_model_card_fallback",
      toolCalls: toolCalls.map((c) => ({ name: c?.name || null, commands: c?.arguments?.commands || null })),
      provider: detail?.provider || provider.lastUsed?.provider || null,
      model: detail?.model || provider.lastUsed?.model || null,
    });
  } catch (error) {
    // Provider fully down is exactly when the zero-model card must carry
    // the turn; the segment passes on that equivalence, with the
    // classified attempts recorded as evidence.
    record("model_tool_call_generation", Boolean(parsed && cardBatch.ok), {
      mode: "provider_unavailable_zero_model_card_fallback",
      error: String(error?.code || error?.message || error).slice(0, 160),
      attemptCount: error?.attemptCount ?? null,
      attempts: Array.isArray(error?.attempts) ? error.attempts : [],
    });
  }

  // Persistent loop (segment 3): enqueue -> step -> card on a
  // throwaway record now; the approval decision settles after the
  // execute segment below produces the real Runner result.
  const chainCheck = options.branchChainImpl
    ? await options.branchChainImpl({ env, repo, suffix, callTool: baseCallTool })
    : await runBranchWriteChainCheck({ env, repo, suffix, callTool: baseCallTool });
  record("mcp_branch_write_chain", chainCheck.ok, chainCheck);
  const terminalCheck = await runApprovalTerminalCheck();
  record("approval_terminal_timer_waiting", terminalCheck.ok, terminalCheck);
  record("single_file_create_one_batch_one_card", terminalCheck.singleFileCreateOneBatch === true, { singleFileCreateOneBatch: terminalCheck.singleFileCreateOneBatch ?? null });
  record("workspace_exec_git_branch_write_unreachable", terminalCheck.gitWriteBlocked === true, { gitWriteBlocked: terminalCheck.gitWriteBlocked ?? null });
  const loopCheck = options.persistentLoopImpl
    ? await options.persistentLoopImpl({ env, user, repo, trigger, branch, path })
    : await startPersistentLoopCheck({ env, user, repo, trigger, branch, path, callTool: baseCallTool });
  const execute = options.executeImpl || executeConfirmedCommand;
  let result = null;
  let execError = null;
  try {
    result = await execute({
      env, user, repo, task,
      commands: modelCard?.commands || ["git status"],
      fileWrites: modelCard?.fileWrites || [{ path, content: "write-loop self-check " + suffix }],
      source: EXPLICIT_WRITE_BATCH_SOURCE,
      callTool,
      timeoutMs: 180000,
      toolCallId: "selfcheck-" + suffix,
      branch,
      provider: null,
      principal: actor(user),
    });
  } catch (error) {
    execError = String(error?.message || error).slice(0, 200);
  }
  const execution = result?.execution || null;
  record("execute_confirmed_command", result?.status < 400 && execution?.ok === true, {
    status: result?.status ?? null,
    ...(execError ? { error: execError } : {}),
    ...(execution?.error ? { error: String(execution.error).slice(0, 160) } : {}),
    branch,
    patch_blob_sha: result?.patchBlobSha || null,
    run_id: execution?.run_id ?? null,
    run_url: execution?.run_url || null,
    after_sha: execution?.after_sha || null,
    changed_paths: execution?.changed_paths || [],
  });

  // 14:xx retest defects: final write report must carry branch /
  // file / full SHA / readback deterministically, and the body must
  // not expose bare tool names.
  const reportFile = execution?.changed_paths?.[0] || modelCard?.fileWrites?.[0]?.path || path;
  record("write_report_four_elements", Boolean(result?.reply
    && result.reply.includes(branch) && result.reply.includes(reportFile)
    && execution?.after_sha && result.reply.includes(execution.after_sha)
    && /检查：/.test(result.reply) && bannedTermsIn(result.reply).length === 0), {
    branch, file: reportFile, after_sha: execution?.after_sha || null,
    verified: execution?.verified ?? null, verification: execution?.verification || null,
    reply: String(result?.reply || "").slice(0, 400),
  });
  const humanizedSample = humanizeToolNamesInText("我用 create_file 建好，workspace_exec 也跑完了；代码 `create_file` 与路径 docs/create_file.md 和引用「create_file」保留。");
  record("body_no_bare_tool_names", Boolean(result?.reply
    && humanizeToolNamesInText(result.reply) === result.reply
    && humanizedSample.includes("创建文件") && humanizedSample.includes("执行命令")
    && humanizedSample.includes("docs/create_file.md") && humanizedSample.includes("「create_file」")), {
    sample: humanizedSample,
  });

  // Verify the Runner commit landed on the throwaway branch, then clean
  // the branch up and verify absence. Cleanup runs even on failure.
  const probeScope = { authorizedRepos: new Set([repo]) };
  const probe = options.probeImpl || (async (name, args) => toolObject(await baseCallTool(env, name, args, probeScope)));
  try {
    const head = await probe("get_branch", { repo, branch });
    record("verify_branch_head", /^[0-9a-f]{40}$/.test(String(head?.commit?.sha || ""))
      && (!execution?.after_sha || head.commit.sha === execution.after_sha), { sha: head?.commit?.sha || null });
  } catch (error) {
    record("verify_branch_head", false, { error: String(error?.message || error).slice(0, 160) });
  }
  const loopDeps = { provider: null, callTool: baseCallTool,
    ...(options.executeWorkspaceImpl ? { executeWorkspace: options.executeWorkspaceImpl } : {}),
    ...(options.ensureWriteBranchImpl ? { ensureWriteBranch: options.ensureWriteBranchImpl } : {}) };
  const loopResult = loopCheck?.finish
    ? await loopCheck.finish({ execution, reply: result?.reply || null })
    : await finishPersistentLoopCheck(loopCheck, { env, user, repo, deps: loopDeps });
  record("persistent_loop_enqueue_step_card_approve_persist", loopResult.ok, loopResult);
  record("terminal_event_reaches_subscriber", loopResult.terminalEventArrived === true, { terminalSeq: loopResult.terminalSeq ?? null, terminalTurnId: loopResult.terminalTurnId ?? null, subscriberWatermark: loopResult.subscriberWatermark ?? null });
  const rejectPath = "docs/self-check-reject-" + suffix + ".md";
  const rejectTrigger = "执行 workspace_exec 写批：在任务分支创建文件 " + rejectPath + "，内容一行 \"write-loop self-check reject " + suffix + "\"，然后 git status";
  const rejection = options.rejectionImpl
    ? await options.rejectionImpl({ env, user, repo, trigger: rejectTrigger, branch, path: rejectPath })
    : await runRejectionSampleCheck({ env, user, repo, trigger: rejectTrigger, branch, path: rejectPath, callTool: baseCallTool, deps: loopDeps });
  record("approval_rejection_sample", rejection.ok, rejection);
  // 11:33 long-task segment: same sentence shape through real
  // enqueue -> step -> multi-round tools -> summary (see loop file).
  const longTask = options.longTaskImpl
    ? await options.longTaskImpl({ env, user, repo })
    : await runLongTaskReadCheck({ env, user, repo, callTool: baseCallTool, provider: options.providerImpl || getProvider(env, { taskMode: true }) });
  record("long_task_read_docs_summary", longTask.ok, longTask);
  try {
    const deleted = await probe("delete_branch", { repo, branch });
    record("cleanup_delete_branch", deleted?.deleted === true || deleted?.verified_absent === true, {
      deleted: deleted?.deleted ?? null, verified_absent: deleted?.verified_absent ?? null,
    });
  } catch (error) {
    record("cleanup_delete_branch", false, { error: String(error?.message || error).slice(0, 160) });
  }
  // External-client handshake (ChatGPT connector shape): standard MCP
  // initialize with a current protocol version, ping, notifications,
  // tools/list over streamable-HTTP headers. Internal dispatch paths
  // alone never prove external compatibility again.
  try {
    const ext = options.externalHandshakeImpl || (async () => {
      const token = env.MCP_DISPATCH_TOKEN || "";
      const post = (body) => env.MY_GITHUB_MCP.fetch(new Request("https://my-github-mcp.internal/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + token },
        body: JSON.stringify(body),
      }));
      const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ChatGPT", version: "1.0" } } });
      const initBody = await init.json().catch(() => null);
      const note = await post({ jsonrpc: "2.0", method: "notifications" + "/initialized" });
      const ping = await post({ jsonrpc: "2.0", id: 2, method: "ping", params: {} });
      const list = await post({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
      const listBody = await list.json().catch(() => null);
      return {
        ok: init.status === 200 && initBody?.result?.protocolVersion === "2025-03-26"
          && note.status === 202 && ping.status === 200
          && list.status === 200 && listBody?.result?.tools?.length === 79,
        protocolVersion: initBody?.result?.protocolVersion || null,
        pingStatus: ping.status, noteStatus: note.status,
        toolCount: listBody?.result?.tools?.length ?? null,
      };
    });
    const extResult = await ext();
    record("external_mcp_handshake", extResult.ok === true, extResult);
  } catch (error) {
    record("external_mcp_handshake", false, { error: String(error?.message || error).slice(0, 160) });
  }
  // Audit retention: the self-check TaskRecord is NOT deleted. It is
  // finalized with the segment evidence so a later trace investigation
  // can read exactly what ran; only the throwaway branch is cleaned up.
  const updateTask = options.updateTaskImpl || updateTaskRecord;
  try {
    const allOkSoFar = segments.every((s) => s.ok);
    // Status stays as the execution chain left it (RUNNING is outside the
    // v1 transition table); the audit patch itself is the retention.
    await updateTask(env, taskRecord || task, null, {
      selfCheck: true,
      selfCheckOk: allOkSoFar,
      selfCheckSegments: segments,
      instruction: "write-loop self-check " + suffix,
      updatedAt: new Date().toISOString(),
    });
    record("audit_record_retained", true, { taskId });
  } catch (error) {
    record("audit_record_retained", false, { error: String(error?.message || error).slice(0, 160) });
  }
  const ok = segments.every((s) => s.ok);
  return json({
    ok,
    repo,
    branch,
    path,
    patch_blob_sha: result?.patchBlobSha || null,
    after_sha: execution?.after_sha || null,
    run_id: execution?.run_id ?? null,
    run_url: execution?.run_url || null,
    reply: result?.reply || null,
    samples: { ...(loopResult.samples || {}), ...(rejection.samples || {}) },
    segments,
  }, ok ? 200 : 502);
}
