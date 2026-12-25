// Race an in-flight call against a cancel poll so pressing Stop really aborts
// the model request / tool dispatch instead of only flipping the UI label.
export async function raceWithCancel(promise, isCancelled, intervalMs = 1000) {
  let settled = false;
  let timer = null;
  const poll = new Promise((_, reject) => {
    timer = setInterval(async () => {
      if (settled) return;
      try { if (await isCancelled()) { settled = true; reject(new Error("task_cancelled")); } } catch { /* keep polling */ }
    }, intervalMs);
  });
  try { return await Promise.race([promise, poll]); }
  finally { settled = true; if (timer) clearInterval(timer); }
}
