// Composer send queue: a message submitted while a turn is running is
// accepted and queued (never silently dropped), then auto-sent with its
// original turnId when the current turn ends. submit() returns false only
// when the message was NOT accepted, so the composer keeps the typed text.
export function createSendQueue({ run, renderQueued, isBusy, isLoading, onLoading } = {}) {
  const queue = [];
  function drain() {
    if (isBusy() || isLoading() || !queue.length) return;
    const next = queue[0];
    const waitMs = (next.retryAt || 0) - Date.now();
    if (waitMs > 0) { setTimeout(drain, waitMs); return; }
    queue.shift();
    void run(next.text, next.explicitRepo, next).finally(drain);
  }
  function submit(text, explicitRepo) {
    if (!text) return false;
    if (isLoading()) { onLoading?.(); return false; }
    if (isBusy()) {
      const item = { text, explicitRepo, turnId: crypto.randomUUID(), rendered: true, attachments: [] };
      renderQueued?.(item);
      queue.push(item);
      return true;
    }
    void run(text, explicitRepo, null).finally(drain);
    return true;
  }
  return {
    submit,
    drain,
    requeue(item, delayMs = 3000) { queue.unshift({ ...item, retryAt: Date.now() + delayMs }); },
    clear() { queue.length = 0; },
    size: () => queue.length,
  };
}
