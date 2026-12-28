import { owned } from "./tasks.mjs";
import { taskRecordStub } from "../workflow/task-store.mjs";

// SSE task event stream; replays events after Last-Event-ID (or ?after=) then pushes live events.
export async function streamTaskEvents(id, request, url, env, user) {
  const r = await owned(id, url, env, user, "task:read", { requireRepositoryAccess: false });
  if (r.error) return r.error;
  const cursor = request.headers.get("last-event-id") ?? url.searchParams.get("after");
  const after = Math.max(0, Math.floor(Number(cursor)) || 0);
  const stream = url.searchParams.get("stream") !== "0";
  const live = url.searchParams.get("live") === "1";
  return taskRecordStub(env, user.userId, r.repo, id).fetch("https://task.internal/events?after=" + after + (stream ? "&stream=1" : "") + (live ? "&live=1" : ""));
}
