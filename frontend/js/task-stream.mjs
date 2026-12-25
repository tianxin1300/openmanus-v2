// One EventSource per followed task; the browser reconnects with Last-Event-ID and the server replays missed events.
export function createTaskStreams({ urlFor, onEvent, onEnd, max = 4, EventSourceImpl = globalThis.EventSource } = {}) {
  const streams = new Map();
  function close(taskId) {
    streams.get(taskId)?.source.close();
    streams.delete(taskId);
  }
  function open(taskId, repo, { restart = false } = {}) {
    if (!EventSourceImpl || !taskId || !repo) return false;
    if (streams.has(taskId)) {
      if (!restart) return true;
      close(taskId);
    }
    if (streams.size >= max) close(streams.keys().next().value);
    const entry = { source: new EventSourceImpl(urlFor(taskId, repo)), lastSeq: 0 };
    entry.source.addEventListener("task", (message) => {
      let event;
      try { event = JSON.parse(message.data); } catch { return; }
      if (!Number.isFinite(event?.seq) || event.seq <= entry.lastSeq) return;
      entry.lastSeq = event.seq;
      onEvent?.(taskId, event);
    });
    entry.source.addEventListener("end", () => {
      close(taskId);
      onEnd?.(taskId);
    });
    streams.set(taskId, entry);
    return true;
  }
  return {
    open,
    close,
    closeAll: () => [...streams.keys()].forEach(close),
    has: (taskId) => streams.has(taskId),
    size: () => streams.size,
  };
}
