async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const err = new Error(data.message || data.error || "http_" + response.status); err.status = response.status; err.code = data.error || ""; err.data = data; throw err; }
  return data;
}

export const api = {
  session: () => request("/api/session"),
  settings: () => request("/api/settings"),
  updateSettings: (patch) =>
    request("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),
  plugins: () => request("/api/plugins"),
  githubApp: () => request("/api/connections/github/app"),
  startGitHubAppConnection: () => request("/api/connections/github/app/start", { method: "POST", body: "{}" }),
  updateGitHubAppRepositories: (selectedRepositoryIds) =>
    request("/api/connections/github/app/repositories", { method: "PUT", body: JSON.stringify({ selectedRepositoryIds }) }),
  runtimeStatus: () => request("/api/runtime/status"),
  manualDeploy: (repo) =>
    request("/api/runtime/deploy", { method: "POST", body: JSON.stringify({ repo }) }),
  repoFiles: (repo) =>
    request("/api/repo/files?repo=" + encodeURIComponent(repo)),
  repoFile: (repo, path, options = {}) => {
    const p = new URLSearchParams({ repo, path });
    if (options.ref) p.set("ref", options.ref);
    if (Number.isFinite(options.offset)) p.set("offset", String(options.offset));
    if (Number.isFinite(options.limit)) p.set("limit", String(options.limit));
    return request("/api/repo/file?" + p.toString());
  },
  tasks: (repo = "") =>
    request("/api/tasks" + (repo ? "?repo=" + encodeURIComponent(repo) : "")),
  chat: (message, repo, taskId, options = {}) =>
    request("/api/chat", {
      method: "POST",
      body: JSON.stringify({
        message,
        repo,
        ...(taskId ? { taskId } : {}),
        ...(options.threadId ? { threadId: options.threadId } : {}),
        ...(options.rootThreadId ? { rootThreadId: options.rootThreadId } : {}),
        ...(options.parentTaskId ? { parentTaskId: options.parentTaskId } : {}),
        ...(options.ref ? { ref: options.ref } : {}),
        ...(options.preferredProvider ? { preferredProvider: options.preferredProvider } : {}),
        ...(options.preferredModel ? { preferredModel: options.preferredModel } : {}),
        ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
        ...(Array.isArray(options.attachments) && options.attachments.length ? { attachments: options.attachments } : {}),
      }),
    }),
  task: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "?repo=" + encodeURIComponent(repo)),
  taskPlugins: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/plugins?repo=" + encodeURIComponent(repo)),
  updateTask: (id, repo, patch) =>
    request("/api/tasks/" + encodeURIComponent(id) + "?repo=" + encodeURIComponent(repo), {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  duplicateTask: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/duplicate?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
  moveTask: (id, repo, targetRepo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/move?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: JSON.stringify({ targetRepo }),
    }),
  diff: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/diff?repo=" + encodeURIComponent(repo)),
  logs: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/logs?repo=" + encodeURIComponent(repo)),
  approve: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/approve?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
  deploy: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/deploy?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
  deleteTask: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "?repo=" + encodeURIComponent(repo), { method: "DELETE" }),
  cancel: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/cancel?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
  evidence: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/evidence?repo=" + encodeURIComponent(repo)),
  queryEvidence: (repo, { taskId = "", correlationId = "" } = {}) => {
    const q = new URLSearchParams({ repo });
    if (taskId) q.set("taskId", taskId);
    if (correlationId) q.set("correlationId", correlationId);
    return request("/api/evidence?" + q.toString());
  },
  recoverAudit: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/audit/recover?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
};
