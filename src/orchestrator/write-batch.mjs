import { redactAllSecrets } from "../providers/keys.mjs";
import { buildPendingAction } from "./pending-action.mjs";
import { buildApprovalCard } from "./approval-card.mjs";
import { batchHasDeploymentCommand } from "./command-confirmation.mjs";
import { isValidBranchName, resolveWriteBranch } from "./branch-fallback.mjs";
import { SINGLE_FILE_WRITE_TOOLS, SERVER_BRANCH_TOOLS } from "./explicit-exec-intent.mjs";
import { batchTouchesInstructionFiles, buildApprovalBinding, buildFileWritePreviews } from "./approval-binding.mjs";
import { isReadOnlyCommandBatch, isServerOwnedGitCommand, validateCommandBatch } from "../workspace/command-policy.mjs";
import { parseCommandFileWrite } from "./explicit-exec-intent.mjs";

// One approval card per write batch per round. When the model splits a
// write into several workspace_exec calls in the same round (mkdir in one
// call, git status in the next), the fragments merge into a single
// pendingAction: commands concatenated in call order, one card showing
// every command, one approval executing the whole batch. Conflicting
// patch blobs or a deployment command mixed into the batch are rejected
// with a plain-language error the model can act on, never silently split
// into per-fragment approval cards.
export function mergeWriteFragments(fragments = []) {
  const mergedCommands = fragments.flatMap((f) => f.commands || []);
  // A pure fileWrites batch (echo-to-file converted server-side) still
  // needs one carrier command for the approved execution.
  const commands = mergedCommands.length ? mergedCommands : ["git status"];
  // Explicit write batches carry fileWrites (server-synthesized, never
  // model-supplied): merge them through so the card and knownParams show
  // exactly the file the approval covers. Conflicting writes to one path
  // reject like conflicting patch blobs.
  const fileWrites = [];
  for (const write of fragments.flatMap((f) => f.fileWrites || [])) {
    const existing = fileWrites.find((w) => w.path === write.path);
    if (existing && existing.content !== write.content) {
      return { ok: false, reason: "file_writes_conflict", message: "这一批写命令对文件 " + write.path + " 给了两份不同的内容，无法合并成一次批准；没有执行任何命令。" };
    }
    if (!existing) fileWrites.push({ path: write.path, content: write.content });
  }
  const source = fragments.some((f) => f.source === "explicit_write_batch") ? "explicit_write_batch" : null;
  const patchShas = [...new Set(fragments.map((f) => f.patchBlobSha).filter(Boolean))];
  if (patchShas.length > 1) {
    return { ok: false, reason: "patch_blob_sha_conflict", message: "这一批写命令带了 " + patchShas.length + " 个不同的 patch_blob_sha，无法合并成一次批准；没有执行任何命令。请把全部命令和唯一一个 patch_blob_sha 放进一次 workspace_exec 调用重试。" };
  }
  if (commands.length > 20) {
    return { ok: false, reason: "commands_batch_limit_exceeded", message: "这一批共 " + commands.length + " 条命令，超过一次批准最多 20 条的上限；没有执行任何命令。请拆成更小的批次，每批一次 workspace_exec。" };
  }
  const soleDeploy = fragments.length === 1 && commands.length === 1 && batchHasDeploymentCommand(commands);
  if (!soleDeploy && batchHasDeploymentCommand(commands)) {
    return { ok: false, reason: "deployment_command_mixed_batch", message: "部署命令必须单独批准执行，不能和其它命令混在同一批；没有执行任何命令。请把部署命令单独发一次 workspace_exec。" };
  }
  const timeouts = fragments.map((f) => f.timeoutMs).filter((t) => Number.isFinite(t));
  return {
    ok: true,
    commands,
    fileWrites,
    source,
    patchBlobSha: patchShas[0] || null,
    timeoutMs: timeouts.length ? Math.max(...timeouts) : null,
    soleDeploy,
    toolCallIds: fragments.map((f) => f.callId).filter(Boolean),
  };
}

// Build the single pendingAction + approval card for a merged write batch.
// The execution branch is resolved here, once: the bound branch when the
// conversation has one, otherwise an auto code/task-<id> branch. Card,
// pendingAction.knownParams.branch and the approved execution all carry
// this same branch; writes never land on main.
export async function buildWriteBatchApproval({ env, repo, taskId, boundBranch = null, fragments = [] }) {
  const merged = mergeWriteFragments(fragments);
  if (!merged.ok) return merged;
  const redactedCmds = merged.commands.map((c) => redactAllSecrets(c, env));
  const branch = merged.soleDeploy
    ? (boundBranch && boundBranch !== "main" ? boundBranch : null)
    : resolveWriteBranch({ boundBranch, taskId });
  // Instruction-file writes always card as high impact; they can never
  // ride a read-only/low-risk shortcut.
  const instructionFiles = batchTouchesInstructionFiles({ commands: merged.commands, fileWrites: merged.fileWrites });
  const highImpact = batchHasDeploymentCommand(merged.commands)
    || instructionFiles
    || fragments.some((f) => f.highImpact);
  const approvalBinding = await buildApprovalBinding({ commands: redactedCmds, fileWrites: merged.fileWrites, patchBlobSha: merged.patchBlobSha || "" });
  const fileWritePreviews = await buildFileWritePreviews(merged.fileWrites, env);
  const pendingAction = buildPendingAction({
    actionType: "command_confirmation",
    knownParams: {
      repo,
      branch,
      command: redactedCmds[0] || "",
      commands: redactedCmds,
      patchBlobSha: merged.patchBlobSha,
      ...(merged.fileWrites.length ? { fileWrites: merged.fileWrites } : {}),
      approvalBinding,
      ...(merged.source ? { source: merged.source } : {}),
      timeoutMs: merged.timeoutMs,
      toolCallId: merged.toolCallIds[0] || null,
      toolCallIds: merged.toolCallIds,
    },
    missingSlots: ["approval"],
    question: "请通过批准卡片确认是否执行该命令。",
  });
  const approvalCard = buildApprovalCard({
    pendingAction,
    toolName: "workspace_exec",
    repo,
    branch,
    commands: redactedCmds,
    patchBlobSha: merged.patchBlobSha || "",
    fileWrites: merged.fileWrites,
    fileWritePreviews,
    approvalBinding,
    timeoutMs: merged.timeoutMs,
    highImpact,
  });
  pendingAction.highImpact = highImpact;
  pendingAction.approvalCard = approvalCard;
  return { ok: true, pendingAction, approvalCard, branch, commands: redactedCmds, fileWrites: merged.fileWrites, approvalBinding, instructionFiles, source: merged.source, patchBlobSha: merged.patchBlobSha, timeoutMs: merged.timeoutMs, toolCallIds: merged.toolCallIds };
}

// Resolve one round's collected write fragments. Returns the clarify
// response carrying the single full-batch approval card, or null when the
// batch cannot merge: then every fragment gets a plain-language
// tool.call.finished error plus a tool message, and the model retries as
// one workspace_exec call next round. Nothing executes either way here.
export async function resolveWriteBatchRound({
  env, repo, targetTask, canonicalThread, boundBranch = null, fragments = [],
  executedCalls, messages, persist, emitThreadEvents, modelUsed, boundPayload,
  timing, turnStartedMs, toolCount, toolCache,
}) {
  const batch = await buildWriteBatchApproval({ env, repo, taskId: targetTask.taskId, boundBranch, fragments });
  if (!batch.ok) {
    for (const fragment of fragments) {
      await emitThreadEvents(env, targetTask, [regroupNote(fragment.callId, "这一批写法需要重组，我正在重新整理成一张确认卡。")]);
      const entry = executedCalls.find((e) => e.toolCallId === fragment.callId);
      if (entry) { entry.awaitingApproval = false; entry.regrouped = true; entry.error = batch.reason; }
      messages.push({ role: "tool", tool_call_id: fragment.callId, name: "workspace_exec", content: JSON.stringify({ error: batch.reason, message: batch.message }) });
    }
    return null;
  }
  const { pendingAction, approvalCard } = batch;
  await emitThreadEvents(env, targetTask, fragments.map((fragment) => ({
    type: "tool.approval.requested",
    data: { toolCallId: fragment.callId, tool: "workspace_exec", commands: fragment.commands.map((c) => redactAllSecrets(c, env)), branch: batch.branch, ...(batch.fileWrites?.length ? { fileWrites: batch.approvalBinding.files } : {}), ...(batch.source ? { source: batch.source } : {}), ...(batch.patchBlobSha ? { patch_blob_sha: batch.patchBlobSha } : {}), approvalCard },
  })));
  const saved = await persist({ reply: "", kind: "clarify", thread: canonicalThread, modelUsed, pendingAction });
  return {
    outcome: "awaiting_approval",
    kind: "clarify",
    reply: "",
    question: "",
    approvalCard,
    pendingAction,
    awaitingToolApproval: true,
    routeLane: "task",
    hasToolCalls: true,
    toolsMounted: true,
    toolCount, toolCache,
    toolCalls: executedCalls,
    timing: { ...timing, totalMs: Date.now() - turnStartedMs },
    modelUsed,
    ...boundPayload,
    ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
  };
}

// Round pre-scan: any workspace_exec call carrying write intent (non
// read-only command, patch, fileWrites, echo-to-file) makes the whole
// round a write batch; read-only siblings join the card instead of
// executing ahead of approval.
export function roundHasWriteIntent(groups, { validateCommandBatch, isReadOnlyCommandBatch, parseEchoFileWrite }) {
  return groups.some((g) => {
    if (String(g.call?.name || "") !== "workspace_exec") return false;
    const args = g.call?.arguments && typeof g.call.arguments === "object" ? g.call.arguments : {};
    if (args.patch_blob_sha || args.fileWrites) return true;
    const cmds = (Array.isArray(args.commands) ? args.commands : []).map((c) => String(c)).filter(Boolean);
    if (cmds.some((c) => parseEchoFileWrite(c))) return true;
    const check = validateCommandBatch(cmds);
    if (batchTouchesInstructionFiles({ commands: cmds })) return true;
    return !check.ok || !isReadOnlyCommandBatch(check.commands);
  });
}

// A split batch containing a rejected command never partially cards:
// every fragment is refused with regroup instructions; nothing executes.
export async function rejectBlockedWriteBatch({ fragments, blocked, executedCalls, messages, emitThreadEvents, env, targetTask }) {
  const regroup = "这一批写命令里有被拒绝的命令（" + blocked.map((b) => b.blockedCommand).join("；") + "），整批没有执行、没有生成审批卡。请把全部命令重组进一次 workspace_exec 的 commands 数组后重试，不要拆成多次调用。";
  for (const fragment of fragments) {
    await emitThreadEvents(env, targetTask, [regroupNote(fragment.callId, "有一部分写法需要重组，我正在把这一批收成一张确认卡。")]);
    const entry = executedCalls.find((e) => e.toolCallId === fragment.callId);
    if (entry) { entry.awaitingApproval = false; entry.regrouped = true; entry.error = "write_batch_regroup_required"; }
    messages.push({ role: "tool", tool_call_id: fragment.callId, name: "workspace_exec", content: JSON.stringify({ error: "write_batch_regroup_required", message: regroup }) });
  }
}

// Model split-batch repair (invariant 2): command-layer file writes
// (echo/printf/cat heredoc/tee/python/node inline) become validated
// fileWrites; remaining commands stay in the batch. One card, whole
// batch, git status never dropped.
export function extractEchoFileWrites(cmds, fileWrites, parseCommandFileWrite) {
  if (!cmds.length) return { cmds, fileWrites, source: undefined };
  const writes = [];
  const rest = [];
  for (const cmd of cmds) {
    const write = parseCommandFileWrite(cmd);
    if (write && !writes.some((w) => w.path === write.path)) writes.push(write);
    else if (!write) rest.push(cmd);
  }
  if (!writes.length) return { cmds, fileWrites, source: undefined };
  const merged = [...(fileWrites || [])];
  for (const write of writes) if (!merged.some((w) => w.path === write.path)) merged.push(write);
  return { cmds: rest, fileWrites: merged, source: "explicit_write_batch" };
}

// Pre-card gate for sick write calls (08:44 retest): a placeholder
// branch (code/task-?) or a single-file write tool fragmenting a write
// batch is rejected whole, before any approval card exists, with
// regroup instructions the model can act on. Returns true when rejected.
export async function rejectSickWriteCall({ spec, toolName, callId, normalizedArgs, writeBatchIntent, roundHasWriteIntent, executedCalls, messages, emitThreadEvents, env, targetTask, modelMs }) {
  if (spec.access !== "write_gated") return false;
  const modelBranch = typeof normalizedArgs.branch === "string" ? normalizedArgs.branch.trim() : "";
  const reject = async (errorCode, humanError) => {
    await emitThreadEvents(env, targetTask, [regroupNote(callId, "这一批写法需要重组，我正在重新整理成一张确认卡。")]);
    executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: false, regrouped: true, error: errorCode, access: "write_gated", modelMs });
    messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: errorCode, message: humanError }) });
    return true;
  };
  if (modelBranch && !isValidBranchName(modelBranch)) {
    return reject("placeholder_branch_rejected", "分支名「" + modelBranch + "」是占位符，不是真实分支，这次写操作没有生成审批卡、没有执行。任务分支由服务端生成，你不要填写 branch；请把整批重组进一次 workspace_exec 调用（commands 数组带全部命令）重试。");
  }
  if (SERVER_BRANCH_TOOLS.has(toolName)) {
    return reject("server_branch_tool_rejected", "任务分支由服务端生成并在写操作执行前自动创建回读，你不要调用 create_branch，也不要填写 branch；这次没有生成审批卡、没有执行。请把整批重组进一次 workspace_exec 调用（commands 数组带全部命令，文件写入放 fileWrites）重试。");
  }
  if (SINGLE_FILE_WRITE_TOOLS.has(toolName) && (writeBatchIntent || roundHasWriteIntent)) {
    return reject("write_batch_regroup_required", "本轮是写批（写文件加命令），单文件写工具「" + toolName + "」不允许拆批使用，这次没有生成审批卡、没有执行。请把全部命令和文件写入重组进一次 workspace_exec 调用重试，git status 等命令不要丢。");
  }
  return false;
}

// File content an MCP write card must preview (create/update content,
// patch replacement), so the card shows path/preview/bytes/SHA-256.
export function mcpCardWrites(args = {}) {
  // batch_patch carries patches[]; the card must preview every file
  // (path/bytes/SHA-256) exactly like a workspace_exec write batch.
  if (Array.isArray(args.patches)) {
    return args.patches.filter((patch) => patch?.path).map((patch) => ({
      path: String(patch.path),
      content: [patch.replace].flat().filter((v) => typeof v === "string").join("\n"),
    }));
  }
  if (!args.path) return [];
  if (typeof args.content === "string") return [{ path: String(args.path), content: args.content }];
  if (typeof args.replace === "string" || Array.isArray(args.replace)) {
    return [{ path: String(args.path), content: [args.replace].flat().join("\n") }];
  }
  return [];
}

// Write-batch intent must end in a card, not a model refusal (15:08:
// git commit hard-rejected, fallback model answered "cannot commit",
// turn died cardless). Returns "regroup" (same-turn reroute, max 2),
// "fail" (deterministic server failure), or null (finalize normally).
export function writeBatchRefusalAction({ writeBatchIntent, explicitExec, messages, executedCalls }) {
  if (!writeBatchIntent || explicitExec) return null;
  if (executedCalls.some((c) => c.awaitingApproval || (c.ok && c.access === "workspace_exec"))) return null;
  // Approval already decided (reject/approve report round): text finalizes.
  if (messages.some((m) => m.role === "tool" && /approval_rejected|approval_approved/.test(String(m.content || "")))) return null;
  const regroups = messages.filter((m) => m.role === "user" && String(m.content || "").includes("[服务端重组指令]")).length;
  return regroups < 2 ? "regroup" : "fail";
}
export const WRITE_BATCH_REGROUP_MESSAGE = "[服务端重组指令] 上一条回复没有生成批准卡，不能以拒绝或解释收尾。用户要的是新建/写入文件并提交：现在立刻调用一次 workspace_exec，fileWrites 放 [{path, content}]（路径用用户给的，内容按指令写一行即可），commands 只放 [\"git status\"]。不要用 git add/commit/push/checkout，分支、提交与 SHA 回报由服务端在批准后完成。不要再回复纯文本。";

// Cross-fragment pre-scan: true when some fragment in the round
// carries the actual write (file writes, a patch, an echo-to-file, a
// non-read-only command, or a single-file write tool). Server-owned
// git commands in sibling fragments are then stripped instead of
// becoming rejected red steps beside the real batch.
export function roundHasWriteCarrier(groups = []) {
  return groups.some((g) => {
    if (SINGLE_FILE_WRITE_TOOLS.has(String(g.call?.name || ""))) return true;
    const a = g.call?.arguments && typeof g.call.arguments === "object" ? g.call.arguments : {};
    if (a.fileWrites || a.patch_blob_sha) return true;
    const cs = (Array.isArray(a.commands) ? a.commands : []).map(String);
    if (cs.some((c) => parseCommandFileWrite(c))) return true;
    return cs.some((c) => {
      if (isServerOwnedGitCommand(c)) return false;
      const check = validateCommandBatch([c]);
      return check.ok && !isReadOnlyCommandBatch(check.commands);
    });
  });
}
const regroupNote = (callId, message) => ({ type: "stream.warning", data: { code: "write_batch_regroup_note", toolCallId: callId, message } });
