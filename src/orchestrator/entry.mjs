import { PROVIDERS, getProvider } from "../providers/index.mjs";
import { parseModelJson } from "../providers/keys.mjs";
import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { bindExecutionContext, deriveCorrelationId, isValidRef } from "../contracts/v1/execution-context.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { createTaskRecord, scheduleTask, getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { auditFor, registerCorrelationTask } from "../audit/index.mjs";
import { json, readJson } from "../shared/http.mjs";
import { sanitizePlan, serverSteps } from "./plan.mjs";
import { normalizeApprovalMode, readUserSettings } from "./settings.mjs";

function repoAllowed(repo, env) {
  const parts = (repo || "").split("/");
  return (
    parts.length === 2 &&
    parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part)) &&
    String(env.AUTH_ALLOWED_REPOS || "").split(",").map((x) => x.trim()).includes(repo)
  );
}

function actor(user) {
  return {
    tenantId: user.userId,
    userId: user.userId,
    actorId: user.actorId,
    actorType: user.actorType,
    authnMethod: user.authnMethod,
    capabilitySet: [
      "chat:send", "task:create", "task:read", "task:approve", "task:cancel",
      "task:advance", "audit:append", "workflow:schedule", "provider:invoke",
      "github:read", "github:branch:create", "github:file:write", "github:checks:read",
      "github:pr:create", "github:pr:merge",
    ],
  };
}

function authorize(user, capability, resource) {
  return evaluatePolicy({ principal: { ...actor(user), resourceScope: resource }, capability, resource });
}

async function audit(env, task, type, payload) {
  await auditFor(env, task).write(buildEventEnvelope(task, type, payload));
}

function normalizeAttachments(raw) {
  if (raw === undefined || raw === null) return { ok: true, items: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "invalid_attachments" };
  if (raw.length > 8) return { ok: false, error: "attachments_count_exceeded" };
  const items = [];
  let totalChars = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return { ok: false, error: "invalid_attachment_item" };
    const kind = ["file", "folder", "mention"].includes(entry.kind) ? entry.kind : "file";
    const name = typeof entry.name === "string" ? entry.name.trim().slice(0, 160) : "";
    const path = typeof entry.path === "string" ? entry.path.trim().slice(0, 240) : "";
    if (!name && !path) return { ok: false, error: "attachment_name_required" };
    const content = typeof entry.content === "string" ? entry.content : "";
    if (content.length > 64000) return { ok: false, error: "attachment_size_exceeded" };
    totalChars += content.length;
    if (totalChars > 120000) return { ok: false, error: "attachments_total_size_exceeded" };
    items.push({ kind, name: name || path, ...(path ? { path } : {}), ...(content ? { content } : {}) });
  }
  return { ok: true, items };
}

function formatAttachmentSummary(attachments) {
  if (!attachments.length) return "";
  return "\n\nAttached context:\n" + attachments.map((a) => {
    const label = "[" + a.kind + "] " + (a.path || a.name);
    return a.content ? label + ":\n" + a.content.slice(0, 4000) : label;
  }).join("\n---\n");
}

async function continueTask(body, env, user, attachments) {
  const resource = { tenantId: user.userId, projectId: body.repo, resourceId: body.taskId };
  const decision = authorize(user, "chat:send", resource);
  const readDecision = authorize(user, "task:read", resource);
  if (!decision.allowed || !readDecision.allowed) return json({ error: "policy_denied" }, 403);
  const task = await getTaskRecord(env, user.userId, body.repo, body.taskId);
  if (!task || task.userId !== user.userId || task.repo !== body.repo) return json({ error: "task_not_found" }, 404);
  if (["AWAITING_APPROVAL", "DELIVERED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(task.status)) return json({ error: "task_not_active" }, 409);
  const auditDecision = authorize(user, "audit:append", resource);
  const advanceDecision = authorize(user, "task:advance", resource);
  if (!auditDecision.allowed || !advanceDecision.allowed) return json({ error: "policy_denied" }, 403);
  await audit(env, task, "task.message.received", { messageLength: body.message.length, attachmentCount: attachments.length });
  const mergedAttachments = [...(task.attachments || []), ...attachments].slice(-8);
  const next = await updateTaskRecord(env, task, null, {
    messages: [...(task.messages || []), { role: "user", content: body.message + formatAttachmentSummary(attachments) }],
    attachments: mergedAttachments,
  });
  return json({ kind: "work", taskId: task.taskId, status: next.status, accepted: true }, 202);
}

export async function handleChat(request, env, user) {
  const body = await readJson(request);
  if (typeof body.message !== "string" || !body.message.trim()) return json({ error: "message_required" }, 400);
  const parsedAtt = normalizeAttachments(body.attachments);
  if (!parsedAtt.ok) return json({ error: parsedAtt.error }, 400);
  const message = body.message.trim(), repo = typeof body.repo === "string" ? body.repo : "";
  if (body.taskId) return continueTask({ ...body, repo, message }, env, user, parsedAtt.items);

  const userSettings = await readUserSettings(env, user.userId);
  const preferredProvider = typeof body.preferredProvider === "string" && body.preferredProvider.trim()
    ? body.preferredProvider.trim().toLowerCase()
    : (userSettings.defaultProvider || "");
  const preferredModel = typeof body.preferredModel === "string" && body.preferredModel.trim()
    ? body.preferredModel.trim().slice(0, 120)
    : (userSettings.defaultModel || "");
  if (preferredProvider && !Object.hasOwn(PROVIDERS, preferredProvider)) {
    return json({ error: "provider_unsupported" }, 400);
  }
  const approvalMode = normalizeApprovalMode(body.approvalMode || userSettings.approvalMode || "confirm_each");
  const providerOrder = Array.isArray(userSettings.providerOrder) ? userSettings.providerOrder : undefined;
  const rotateKeysOn429 = typeof userSettings.rotateKeysOn429 === "boolean" ? userSettings.rotateKeysOn429 : true;

  const chatId = crypto.randomUUID(), chatTask = { taskId: "chat-" + chatId, userId: user.userId, repo: repo || "chat", ref: "main", parentTaskId: null, correlationId: "corr-chat-" + chatId };
  const resource = { tenantId: user.userId, projectId: repo || "chat", resourceId: chatTask.taskId };
  const decision = authorize(user, "chat:send", resource);
  if (!decision.allowed) return json({ error: "policy_denied", reason: decision.reason }, 403);
  const auditDecision = authorize(user, "audit:append", resource);
  if (!auditDecision.allowed) return json({ error: "policy_denied", reason: auditDecision.reason }, 403);
  try {
    await audit(env, chatTask, "chat.message.received", { messageLength: message.length, attachmentCount: parsedAtt.items.length });
  } catch {
    return json({ error: "audit_unavailable", message: "审计写入失败，已拒绝执行。" }, 503);
  }
  const providerDecision = authorize(user, "provider:invoke", resource);
  if (!providerDecision.allowed) return json({ error: "policy_denied", reason: providerDecision.reason }, 403);

  const provider = getProvider(env, {
    ...(preferredProvider ? { preferredProvider } : {}),
    ...(preferredModel ? { preferredModel } : {}),
    ...(providerOrder ? { providerOrder } : {}),
    rotateKeysOn429,
  });
  const userPrompt = message + formatAttachmentSummary(parsedAtt.items);
  const output = await provider.complete([
    { role: "system", content: "Classify the user's intent strictly by semantics. Return JSON only: {kind:'chat'|'work'|'clarify',reply?:string,question?:string}. Choose 'chat' for questions, explanations, summaries, code review discussion, or casual conversation that should NOT modify the repository. Choose 'work' ONLY when the user explicitly requests creating, modifying, fixing, deleting, or deploying repository code/docs/tests/config with clear scope. Choose 'clarify' when intent or target scope is ambiguous or incomplete; provide a concise clarifying question in question (never assume or start modifying files). For 'chat', include a clear Markdown answer in reply." },
    { role: "user", content: userPrompt },
  ]);
  let result;
  try { result = parseModelJson(output); } catch { throw new Error("provider_invalid_classification_json"); }
  let modelUsed = provider.lastUsed || { provider: provider.provider, model: provider.model };
  if (result.kind === "clarify") {
    const question = typeof result.question === "string" && result.question.trim()
      ? result.question.trim()
      : (typeof result.reply === "string" && result.reply.trim() ? result.reply.trim() : "请明确说明你要修改的目标文件、具体改动内容，或你希望先只做分析还是直接执行改动？");
    return json({ kind: "clarify", reply: question, question, modelUsed });
  }
  if (result.kind !== "work") {
    let reply = typeof result.reply === "string" ? result.reply.trim() : "";
    if (!reply) {
      reply = await provider.complete([
        { role: "system", content: "You are a concise engineering assistant. Reply in clear Markdown with fenced code blocks and inline code where helpful." },
        { role: "user", content: userPrompt },
      ]);
      modelUsed = provider.lastUsed || modelUsed;
    }
    return json({ kind: "chat", reply, modelUsed });
  }
  if (!repo) {
    const question = "请先选择要操作的目标仓库，再继续执行这项改动。";
    return json({ kind: "clarify", reply: question, question, modelUsed });
  }

  return startTask(message, repo, env, user, provider, {
    preferredProvider,
    preferredModel,
    providerOrder,
    rotateKeysOn429,
    approvalMode,
    attachments: parsedAtt.items,
    parentTaskId: typeof body.parentTaskId === "string" ? body.parentTaskId.trim() : (typeof body.parent_task_id === "string" ? body.parent_task_id.trim() : null),
    ref: typeof body.ref === "string" && body.ref.trim() ? body.ref.trim() : "main",
  });
}

export async function startTask(instruction, repo, env, user, provider, options = {}) {
  if (!repoAllowed(repo, env)) return json({ error: "repository_not_allowlisted" }, 403);
  const ref = typeof options.ref === "string" && options.ref ? options.ref : "main";
  if (!isValidRef(ref)) return json({ error: "invalid_ref" }, 400);
  const id = crypto.randomUUID().replace(/-/g, "");
  const attachments = Array.isArray(options.attachments) ? options.attachments : [];

  let parentTask = null;
  const requestedParentId = options.parentTaskId || null;
  if (requestedParentId) {
    parentTask = await getTaskRecord(env, user.userId, repo, requestedParentId);
    if (!parentTask || parentTask.userId !== user.userId || parentTask.repo !== repo) {
      return json({ error: "parent_task_not_found" }, 404);
    }
  }
  const correlationId = deriveCorrelationId({ taskId: id, parentTask });
  const parentTaskId = parentTask ? parentTask.taskId : null;
  const now = new Date().toISOString();

  const task = {
    taskId: id,
    userId: user.userId,
    repo,
    ref,
    parentTaskId,
    correlationId,
    auditState: "complete",
    status: "RECEIVED",
    version: 1,
    instruction,
    messages: [{ role: "user", content: instruction }],
    attachments,
    preferredProvider: options.preferredProvider || null,
    preferredModel: options.preferredModel || null,
    providerOrder: Array.isArray(options.providerOrder) ? options.providerOrder : null,
    rotateKeysOn429: typeof options.rotateKeysOn429 === "boolean" ? options.rotateKeysOn429 : true,
    approvalMode: normalizeApprovalMode(options.approvalMode || "confirm_each"),
    steps: [],
    diff: [],
    branch: null,
    pr: null,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  const resource = { tenantId: user.userId, projectId: repo, resourceId: id };
  const decision = authorize(user, "task:create", resource);
  if (!decision.allowed) return json({ error: "policy_denied", reason: decision.reason }, 403);
  task.executionContext = bindExecutionContext({
    principal: actor(user),
    task: { projectId: repo, ref, taskId: id, parentTaskId, correlationId, operation: "task.create" },
    authorization: { policyDecisionId: crypto.randomUUID(), capabilitySet: actor(user).capabilitySet, resourceScope: resource },
    control: { deadline: new Date(Date.now() + 900000).toISOString(), budget: { maxModelCalls: 16 }, idempotencyKey: crypto.randomUUID() },
    evidence: { traceId: crypto.randomUUID(), eventId: crypto.randomUUID(), evidenceRefs: [] },
  });
  const bindCheck = assertPolicyBinding({
    context: task.executionContext,
    policyDecision: decision,
    scope: { principal: user.userId, repo, ref, task: id },
  });
  if (!bindCheck.ok) return json({ error: "policy_denied", reason: bindCheck.reason }, 403);
  const auditDecision = authorize(user, "audit:append", resource);
  if (!auditDecision.allowed) return json({ error: "policy_denied", reason: auditDecision.reason }, 403);
  try {
    await audit(env, task, "task.received", { repo, ref, contextVersion: "v1", attachmentCount: attachments.length });
  } catch {
    return json({ error: "audit_unavailable", message: "审计写入失败，任务未创建。" }, 503);
  }
  const providerDecision = authorize(user, "provider:invoke", resource);
  if (!providerDecision.allowed) return json({ error: "policy_denied", reason: providerDecision.reason }, 403);
  const plan = parseModelJson(await provider.complete([
    { role: "system", content: "Return JSON {steps:[{id,title}]} using lowercase hyphenated slug ids (e.g. add-smoke-note). Make a concrete ordered implementation plan. Each step should be independently executable as a small code change. Never include verification, CI, PR, approval, merge or deployment steps." },
    { role: "user", content: instruction + formatAttachmentSummary(attachments) },
  ]));
  task.steps = serverSteps(sanitizePlan(plan));
  try {
    await audit(env, task, "task.context_bound", { repo, ref, contextVersion: "v1", modelStepCount: task.steps.filter((s) => s.source === "model").length });
  } catch {
    return json({ error: "audit_unavailable", message: "审计写入失败，任务未创建。" }, 503);
  }
  await createTaskRecord(env, task);
  await registerCorrelationTask(env, task);
  const advanceDecision = authorize(user, "task:advance", resource);
  if (!advanceDecision.allowed) return json({ error: "policy_denied", reason: advanceDecision.reason }, 403);
  const modelUsed = provider.lastUsed || { provider: provider.provider, model: provider.model };
  const bound = await updateTaskRecord(env, task, "CONTEXT_BOUND", {
    steps: task.steps,
    modelUsed,
    modelHistory: modelUsed ? [modelUsed] : [],
  });
  const auditScheduleDecision = authorize(user, "audit:append", resource);
  if (!auditScheduleDecision.allowed) return json({ error: "policy_denied", reason: auditScheduleDecision.reason }, 403);
  try {
    await audit(env, bound, "task.execution.scheduled", {});
  } catch {
    return json({ error: "audit_unavailable", message: "调度前审计写入失败，已停止调度。" }, 503);
  }
  const scheduleDecision = authorize(user, "workflow:schedule", resource);
  if (!scheduleDecision.allowed) return json({ error: "policy_denied", reason: scheduleDecision.reason }, 403);
  await scheduleTask(env, bound);
  return json({ kind: "work", taskId: id, parentTaskId, correlationId, ref, status: "CONTEXT_BOUND", steps: task.steps, modelUsed }, 202);
}
