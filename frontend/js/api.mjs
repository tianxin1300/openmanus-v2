async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error || "http_" + response.status);
  return data;
}

export const api = {
  session: () => request("/api/session"),
  chat: (message, repo, taskId) =>
    request("/api/chat", {
      method: "POST",
      body: JSON.stringify({ message, repo, ...(taskId ? { taskId } : {}) }),
    }),
  task: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "?repo=" + encodeURIComponent(repo)),
  diff: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/diff?repo=" + encodeURIComponent(repo)),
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
  cancel: (id, repo) =>
    request("/api/tasks/" + encodeURIComponent(id) + "/cancel?repo=" + encodeURIComponent(repo), {
      method: "POST",
      body: "{}",
    }),
};
