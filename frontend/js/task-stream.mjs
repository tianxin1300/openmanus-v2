// One EventSource per followed task (segment 3 stream hardening,
// invariant 4/7): terminal "end" never reconnects; drops reconnect
// with exponential backoff up to a cap, resuming after the last
// applied seq; a seq gap triggers an immediate afterSeq re-pull so
// missed events replay in order instead of applying out of order.
export const STREAM_MAX_RECONNECTS = 8;
export function streamBackoffMs(attempt, baseMs = 1000) {
  return Math.min(15000, baseMs * 2 ** Math.max(0, attempt - 1));
}

export function createTaskStreams({
  urlFor, onEvent, onEnd, onWarning, max = 4, EventSourceImpl = globalThis.EventSource,
  maxReconnects = STREAM_MAX_RECONNECTS, reconnectBaseMs = 1000,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
} = {}) {
  const streams = new Map();
  function close(taskId) {
    const entry = streams.get(taskId);
    if (!entry) return;
    entry.ended = true;
    if (entry.timer) clearTimeoutImpl(entry.timer);
    entry.source?.close();
    streams.delete(taskId);
  }
  function connect(taskId, repo, entry) {
    entry.source = new EventSourceImpl(urlFor(taskId, repo, entry.lastSeq, { live: entry.live }));
    entry.source.addEventListener("task", (message) => {
      if (entry.ended) return;
      let event;
      try { event = JSON.parse(message.data); } catch { return; }
      if (!Number.isFinite(event?.seq) || event.seq <= entry.lastSeq) return;
      if (entry.lastSeq > 0 && event.seq > entry.lastSeq + 1 && entry.gapAt !== entry.lastSeq) {
        // Gap: events were missed. Re-pull from afterSeq; the replay
        // redelivers this event in order. If the same gap repeats
        // (retention truncation), accept and jump instead of looping.
        entry.gapAt = entry.lastSeq;
        onWarning?.(taskId, "实时连接出现缺口，正在按序号补拉缺失事件…");
        entry.source.close();
        connect(taskId, repo, entry);
        return;
      }
      entry.gapAt = null;
      entry.reconnects = 0;
      entry.lastSeq = event.seq;
      onEvent?.(taskId, event);
    });
    entry.source.addEventListener("end", () => {
      if (entry.ended) return;
      close(taskId);
      onEnd?.(taskId);
    });
    entry.source.onerror = () => {
      if (entry.ended || !streams.has(taskId)) return;
      entry.source?.close();
      entry.reconnects += 1;
      if (entry.reconnects > maxReconnects) {
        onWarning?.(taskId, "实时连接多次中断，已停止自动重连；任务仍在服务端继续，刷新对话可恢复最新状态。");
        close(taskId);
        onEnd?.(taskId);
        return;
      }
      if (entry.reconnects === 1) onWarning?.(taskId, "连接中断，任务仍在服务端继续，正在自动重连…");
      entry.timer = setTimeoutImpl(() => {
        entry.timer = null;
        if (!entry.ended && streams.has(taskId)) connect(taskId, repo, entry);
      }, streamBackoffMs(entry.reconnects, reconnectBaseMs));
      entry.timer?.unref?.();
    };
  }
  function open(taskId, repo, { restart = false, afterSeq = 0, live = false } = {}) {
    if (!EventSourceImpl || !taskId || !repo) return false;
    if (streams.has(taskId)) {
      if (!restart) return true;
      close(taskId);
    }
    if (streams.size >= max) close(streams.keys().next().value);
    const entry = {
      source: null, lastSeq: Number.isSafeInteger(afterSeq) && afterSeq > 0 ? afterSeq : 0,
      ended: false, reconnects: 0, gapAt: null, timer: null, live: Boolean(live),
    };
    streams.set(taskId, entry);
    connect(taskId, repo, entry);
    return true;
  }
  return {
    open,
    close,
    closeAll: () => [...streams.keys()].forEach(close),
    has: (taskId) => streams.has(taskId),
    size: () => streams.size,
    lastSeq: (taskId) => streams.get(taskId)?.lastSeq || 0,
  };
}
