// Coalescing assistant.delta emitter.
//
// Model tokens must never wait on Durable Object persistence: onToken only
// enqueues (synchronously) and returns. Buffered text flushes as one batched
// event append every `flushMs` or once `flushChars` accumulate, whichever
// comes first. Flushes are chained so batches land in enqueue order, and
// callers await flush() before emitting tool events / ending a round, which
// keeps narration strictly ahead of the tool rows it introduces.
// Offsets are per-round character positions, unchanged from the old
// per-token emitter; a merged chunk carries the offset of its first token.
export function createDeltaQueue({ emit, turnId = null, flushMs = 50, flushChars = 160 } = {}) {
  let pending = [];
  let pendingChars = 0;
  let timer = null;
  let chain = Promise.resolve();
  const offsets = new Map();

  function takeBatch() {
    const batch = pending;
    pending = [];
    pendingChars = 0;
    if (timer) { clearTimeout(timer); timer = null; }
    return batch;
  }

  function flush() {
    if (!pending.length) return chain;
    const batch = takeBatch();
    chain = chain.then(async () => {
      try {
        await emit(batch.map((item) => ({
          type: "assistant.delta",
          data: { text: item.text, turnId, round: item.round, offset: item.offset },
        })));
      } catch {
        // Streaming persistence is best-effort; the final reply is persisted
        // separately and must not be blocked by a delta append failure.
      }
    });
    return chain;
  }

  function push(text, round = 0) {
    const chunk = String(text || "");
    if (!chunk) return;
    const offset = offsets.get(round) || 0;
    offsets.set(round, offset + chunk.length);
    const last = pending[pending.length - 1];
    if (last && last.round === round && last.offset + last.text.length === offset) {
      last.text += chunk;
    } else {
      pending.push({ text: chunk, round, offset });
    }
    pendingChars += chunk.length;
    if (pendingChars >= flushChars) {
      void flush();
    } else if (!timer) {
      timer = setTimeout(() => { timer = null; void flush(); }, flushMs);
      timer.unref?.();
    }
  }

  return {
    push,
    flush,
    // Provider onToken shape: enqueue and return immediately, never await DO.
    onToken: (round) => (delta) => { push(delta, round); },
    // Server narration: enqueue, then wait for the ordered flush chain so
    // the text is durable (and streamed) before any tool event follows.
    narrate: async (text, round = 0) => { push(text, round); await flush(); },
    pendingChars: () => pendingChars,
  };
}
