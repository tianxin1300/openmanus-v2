// Live assistant text bubble: appends assistant.delta chunks in place.
// A new round starts a new paragraph; earlier narration is never cleared.
export function createAssistantStream({ container, createElement } = {}) {
  let bubble = null, bodyEl = null, summaryHost = null, text = "", activeTurnId = "", activeRound = 0, appliedOffset = 0;
  function ensureBubble() {
    if (bubble) return bubble;
    if (!container) return null;
    if (typeof createElement === "function") {
      bubble = createElement({ role: "assistant", text: "", meta: { turnId: activeTurnId || undefined } });
      bubble.classList?.add?.("streaming");
      bodyEl = bubble.querySelector?.(".msg-body") || bubble;
    } else if (typeof document !== "undefined") {
      bubble = document.createElement("article");
      bubble.className = "message assistant streaming";
      bubble.dataset.role = "assistant";
      if (activeTurnId) bubble.dataset.turnId = activeTurnId;
      bodyEl = document.createElement("div");
      bodyEl.className = "msg-body msg-stream-body";
      bubble.append(bodyEl);
    }
    if (bubble && activeTurnId) { bubble.dataset.turnId = activeTurnId; bubble.dataset.role = "assistant"; }
    container.querySelector?.("#welcome")?.remove?.();
    if (bubble && container.append) container.append(bubble);
    return bubble;
  }
  // Pending row at send time (12:25: blank screen until the final
  // reply). The placeholder is replaced by the first delta / summary
  // host and removed by finish(); it is not a work summary, so
  // ordinary chat still shows no task row (invariant 9).
  function begin(turnId = "") {
    finish(); activeTurnId = String(turnId || ""); activeRound = 0; appliedOffset = 0; text = "";
    ensureBubble();
    if (bodyEl && !text) { bodyEl.textContent = "正在思考…"; bodyEl.classList?.add?.("msg-pending"); }
    if (container && typeof container.scrollTop === "number" && typeof container.scrollHeight === "number") container.scrollTop = container.scrollHeight;
  }
  function applyDelta(data = {}) {
    const chunk = typeof data === "string" ? data : String(data?.text ?? ""); if (!chunk) return false;
    const dTurn = typeof data === "object" && data?.turnId ? String(data.turnId) : "";
    if (activeTurnId && dTurn && dTurn !== activeTurnId) return false;
    const dRound = typeof data === "object" && Number.isSafeInteger(data?.round) ? data.round : activeRound;
    if (dRound < activeRound) return false;
    if (dRound > activeRound) {
      activeRound = dRound;
      appliedOffset = 0;
      if (text && !text.endsWith("\n\n")) append(text.endsWith("\n") ? "\n" : "\n\n");
    }
    const dOffset = typeof data === "object" && Number.isSafeInteger(data?.offset) ? data.offset : null;
    let slice = chunk;
    if (dOffset !== null) { if (dOffset + chunk.length <= appliedOffset) return false; if (dOffset < appliedOffset) slice = chunk.slice(appliedOffset - dOffset); appliedOffset = Math.max(appliedOffset, dOffset + chunk.length); }
    else appliedOffset += chunk.length;
    if (!slice) return false; append(slice); return true;
  }
  function append(delta) {
    const chunk = String(delta || "");
    if (!chunk) return;
    ensureBubble();
    text += chunk;
    if (bodyEl) { bodyEl.textContent = text; bodyEl.classList?.remove?.("msg-pending"); }
    if (container && typeof container.scrollTop === "number" && typeof container.scrollHeight === "number") container.scrollTop = container.scrollHeight;
  }
  function attachSummary(host) {
    if (!host) return;
    ensureBubble();
    if (bodyEl && !text) { bodyEl.textContent = ""; bodyEl.classList?.remove?.("msg-pending"); }
    if (summaryHost !== host && bubble) {
      summaryHost = host;
      if (bodyEl?.before) bodyEl.before(host);
      else if (bubble.prepend) bubble.prepend(host);
      else bubble.append?.(host);
    }
  }
  function finish({ keepSummary = false } = {}) {
    if (!bubble) { summaryHost = null; text = ""; return null; }
    if (keepSummary && summaryHost) {
      bubble.classList?.remove?.("streaming");
      const saved = summaryHost;
      bubble = null; bodyEl = null; summaryHost = null; text = ""; activeTurnId = ""; activeRound = 0; appliedOffset = 0;
      return saved;
    }
    bubble.remove?.();
    bubble = null; bodyEl = null; summaryHost = null; text = "";
    return null;
  }
  return { begin, append, applyDelta, ensureBubble, attachSummary, getSummaryHost: () => summaryHost, getText: () => text, finish, bubble: () => bubble };
}
