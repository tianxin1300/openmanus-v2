import { deriveAuthoritativePrState } from "../orchestrator/pr-state.mjs";

export function taskObjectKey(userId, repo, taskId) {
  return userId + "\u0000" + repo + "\u0000" + taskId;
}

export function taskIndexObjectKey(userId, repo) {
  return userId + "\u0000" + repo + "\u0000__index__";
}

export function runnerClaimPointerKey(tenantKey, claimId) {
  return "__runner_claim__\u0000" + tenantKey + "\u0000" + claimId;
}

function stubFor(env, userId, repo, taskId) {
  return env.TASKS.get(env.TASKS.idFromName(taskObjectKey(userId, repo, taskId)));
}
export const taskRecordStub = stubFor;

export async function appendTaskEvents(env, task, events) {
  if (!events?.length) return { ok: true, appended: 0, lastSeq: null };
  if (!env?.TASKS || !task?.userId || !task?.repo || !task?.taskId) {
    const error = "task_event_store_unavailable";
    console.error("appendTaskEvents_failed", task?.taskId || "", error);
    return { ok: false, error, message: "事件存储不可用，实时输出未持久化。" };
  }
  try {
    const response = await stubFor(env, task.userId, task.repo, task.taskId).fetch("https://task.internal/events/append", {
      method: "POST",
      body: JSON.stringify({ events }),
    });
    if (!response.ok) {
      const error = "task_event_append_http_" + response.status;
      console.error("appendTaskEvents_failed", task.taskId, error);
      return { ok: false, error, message: "事件日志写入失败（HTTP " + response.status + "），请查看最终日志。" };
    }
    const data = await response.json().catch(() => ({}));
    return { ok: true, appended: Number(data?.appended) || events.length, lastSeq: data?.lastSeq ?? null };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error("appendTaskEvents_failed", task.taskId, error);
    return { ok: false, error, message: "事件日志持久化异常：" + error.slice(0, 120) };
  }
}

export function summarizeTask(task) {
  return {
    taskId: task.taskId,
    parentTaskId: task.parentTaskId ?? null,
    upgradedFromThreadId: task.upgradedFromThreadId ?? null,
    correlationId: task.correlationId || null,
    repo: task.repo,
    ref: task.ref || task.executionContext?.ref || "main",
    threadType: task.threadType === "chat" || task.status === "CHAT" ? "chat" : "work",
    status: task.status,
    auditState: task.auditState || (task.status === "PARTIALLY_DELIVERED" ? "partial" : "complete"),
    instruction: String(task.instruction || "").slice(0, 140),
    customTitle: typeof task.customTitle === "string" && task.customTitle ? task.customTitle : null,
    summary: String(task.summary || "").slice(0, 140),
    pinned: Boolean(task.pinned),
    unread: Boolean(task.unread),
    archived: Boolean(task.archived),
    enabledPlugins: Array.isArray(task.enabledPlugins) ? task.enabledPlugins : [],
    createdAt: task.createdAt || null,
    updatedAt: task.updatedAt || null,
    ...(() => {
      const auth = deriveAuthoritativePrState(task);
      return { prNumber: auth.number, prUrl: auth.url, prState: auth.state, prMerged: auth.merged, mergeSha: auth.mergeSha };
    })(),
    approvalExpiresAt: task.approvalExpiresAt || null,
    expiredAt: task.expiredAt || null,
    streamWarning: task.streamWarning || null,
    needsDeploy: Boolean(task.needsDeploy),
    modelUsed: task.modelUsed || null,
    deployedVersionId: task.deployedVersionId || null,
  };
}

async function indexUpsert(env, task) {
  try {
    if (!env?.TASKS || !task?.userId || !task?.repo || !task?.taskId) return;
    if (task.status === "EXPIRED") {
      await removeTaskIndexEntry(env, task.userId, task.repo, task.taskId);
      return;
    }
    const stub = env.TASKS.get(env.TASKS.idFromName(taskIndexObjectKey(task.userId, task.repo)));
    await stub.fetch("https://task.internal/index/upsert", {
      method: "POST",
      body: JSON.stringify(summarizeTask(task)),
    });
  } catch {
    /* Best-effort task history index; never fail task state persistence or legacy minimal DO stubs. */
  }
}

export async function removeTaskIndexEntry(env, userId, repo, taskId) {
  try {
    if (!env?.TASKS || !userId || !repo || !taskId) return;
    const stub = env.TASKS.get(env.TASKS.idFromName(taskIndexObjectKey(userId, repo)));
    await stub.fetch("https://task.internal/index/remove", {
      method: "POST",
      body: JSON.stringify({ taskId }),
    });
  } catch {
    /* Best-effort index removal */
  }
}

export async function listTaskRecords(env, userId, repo) {
  if (!env?.TASKS || !userId || !repo) return [];
  const stub = env.TASKS.get(env.TASKS.idFromName(taskIndexObjectKey(userId, repo)));
  const response = await stub.fetch("https://task.internal/index/list");
  if (!response.ok) throw new Error("task_index_http_" + response.status);
  const data = await response.json().catch(() => ({}));
  if (!Array.isArray(data?.tasks)) throw new Error("task_index_response_invalid");
  return data.tasks;
}

export async function createTaskRecord(env, task) {
  const response = await stubFor(env, task.userId, task.repo, task.taskId).fetch("https://task.internal/create", {
    method: "POST",
    body: JSON.stringify(task),
  });
  if (!response.ok) throw new Error("task_create_http_" + response.status);
  const created = await response.json();
  await indexUpsert(env, created);
  return created;
}
export async function upsertTaskRecord(env, task) {
  const stub = stubFor(env, task.userId, task.repo, task.taskId);
  let response = await stub.fetch("https://task.internal/upsert", {
    method: "POST",
    body: JSON.stringify(task),
  });
  if (response.status === 404) {
    response = await stub.fetch("https://task.internal/create", {
      method: "POST",
      body: JSON.stringify(task),
    });
  }
  if (!response.ok) throw new Error("task_upsert_http_" + response.status);
  const saved = await response.json();
  await indexUpsert(env, saved);
  return saved;
}

export async function scheduleTask(env, task) {
  const response = await stubFor(env, task.userId, task.repo, task.taskId).fetch("https://task.internal/start", {
    method: "POST",
  });
  if (!response.ok) throw new Error("task_schedule_http_" + response.status);
}

export async function getTaskRecord(env, userId, repo, taskId) {
  return (await stubFor(env, userId, repo, taskId).fetch("https://task.internal/read")).json();
}

export async function deleteTaskRecord(env, userId, repo, taskId) {
  const response = await stubFor(env, userId, repo, taskId).fetch("https://task.internal/delete", {
    method: "POST",
    body: JSON.stringify({ taskId }),
  });
  if (!response.ok) {
    const err = new Error("task_delete_http_" + response.status);
    err.status = response.status;
    throw err;
  }
  const data = await response.json().catch(() => ({ deleted: true, taskId }));
  await removeTaskIndexEntry(env, userId, repo, taskId);
  return data;
}

function messageKey(message) {
  return [message?.role || "", message?.content || "", message?.at || "", message?.metaType || ""].join("\\u0000");
}

function mergeAppendOnlyMessages(baseMessages, incomingMessages, currentMessages) {
  if (!Array.isArray(baseMessages) || !Array.isArray(incomingMessages) || !Array.isArray(currentMessages) || incomingMessages.length < baseMessages.length) return null;
  if (!baseMessages.every((message, index) => messageKey(message) === messageKey(incomingMessages[index]))) return null;
  const merged = [...currentMessages];
  const seen = new Set(merged.map(messageKey));
  for (const message of incomingMessages.slice(baseMessages.length)) {
    const key = messageKey(message);
    if (!seen.has(key)) { merged.push(message); seen.add(key); }
  }
  return merged;
}

export async function updateTaskRecord(env, task, status = null, patch = {}) {
  const stub = stubFor(env, task.userId, task.repo, task.taskId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await (await stub.fetch("https://task.internal/read")).json();
    if (!current) throw new Error("task_not_found");
    if (current.status === "CANCELLED" && status !== "CANCELLED" && status !== null) throw new Error("task_cancelled");
    const nextPatch = { ...patch };
    if (Object.hasOwn(nextPatch, "messages")) {
      const mergedMessages = mergeAppendOnlyMessages(task.messages, nextPatch.messages, current.messages);
      if (mergedMessages) nextPatch.messages = mergedMessages;
    }
    const response = await stub.fetch("https://task.internal/update", {
      method: "POST",
      body: JSON.stringify({ taskId: task.taskId, expectedVersion: current.version, status, patch: nextPatch }),
    });
    if (response.ok) {
      const next = await response.json();
      Object.assign(task, next);
      await indexUpsert(env, next);
      return next;
    }
    if (response.status !== 409) throw new Error("task_update_http_" + response.status);
    const errBody = await response.json().catch(() => ({}));
    if (errBody?.error === "immutable_context_field") {
      throw new Error(errBody.reason || "immutable_context_field");
    }
  }
  throw new Error("task_update_conflict");
}


export async function scheduleDeployFollowUp(env, task, delayMs = 15000) {
  if (!env?.TASKS || !task?.userId || !task?.repo || !task?.taskId) return;
  const response = await stubFor(env, task.userId, task.repo, task.taskId).fetch("https://task.internal/deploy/schedule", {
    method: "POST",
    body: JSON.stringify({ delayMs }),
  });
  if (!response.ok) throw new Error("task_deploy_schedule_http_" + response.status);
}
