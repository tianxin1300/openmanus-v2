// Explicit-command narration + slim report-round decisions for the tool loop.

// Human one-liner the server streams before running an explicit command, so
// the user sees intent immediately instead of waiting on a forced model round.
export function explicitNarration(commands = []) {
  const list = (Array.isArray(commands) ? commands : []).map((c) => String(c).trim()).filter(Boolean);
  if (list.length === 1) {
    const cmd = list[0];
    if (/^git\s+branch(\s|$)/.test(cmd) && !/\s-[dD]\b|\s--delete\b/.test(cmd)) return "好，我查一下当前分支。";
    if (/^git\s+status\b/.test(cmd)) return "好，我看一下工作区状态。";
    if (/^git\s+log\b/.test(cmd)) return "好，我看一下最近的提交。";
    if (/^git\s+diff\b/.test(cmd)) return "好，我看一下改动。";
    return "好，我来执行 `" + cmd + "`。";
  }
  return "好，我依次执行这 " + list.length + " 条命令。";
}

// A report round is the model call right after a completed tool batch. It is
// slimmed (no tools, capped tokens, truncated history) only for an explicit
// command, where the user named the exact command and nothing can still need
// a follow-up tool call decision from the model. Non-explicit tasks keep the
// full tool mount and history after read-only batches too, so multi-step
// read-only investigation is never truncated into a summary-only round.
// The loop only reaches a report round after the explicit batch finished
// (approval returns early, terminal failure and cancellation break out), so
// explicit + executed + not awaiting approval is the whole criterion; do
// not gate it on a separate round-completed flag that can drift from the
// executed-calls record and silently re-mount the full tool list.
export function isSlimReportRound({ explicitExec = null, executedCalls = [] } = {}) {
  if (!explicitExec || !executedCalls.length) return false;
  if (executedCalls.some((call) => call.awaitingApproval)) return false;
  return true;
}

const TOOL_CONTENT_CAP = 6000;

// system + latest user + the assistant tool_calls / tool results of the last
// batch. History and earlier rounds are dropped; tool payloads are capped so
// a huge stdout cannot blow up the report call. The assistant tool_calls
// message stays because tool-role messages are only valid after it.
export function buildReportMessages(messages = []) {
  const system = messages.find((m) => m.role === "system");
  const lastAssistantIdx = messages.map((m) => m.role).lastIndexOf("assistant");
  const userBeforeTools = [...messages.slice(0, lastAssistantIdx < 0 ? messages.length : lastAssistantIdx)]
    .reverse().find((m) => m.role === "user");
  const tail = lastAssistantIdx >= 0 ? messages.slice(lastAssistantIdx) : [];
  const out = [];
  if (system) out.push(system);
  if (userBeforeTools) out.push(userBeforeTools);
  for (const msg of tail) {
    if (msg.role === "tool") {
      const content = String(msg.content ?? "");
      out.push({ ...msg, content: content.length > TOOL_CONTENT_CAP ? content.slice(0, TOOL_CONTENT_CAP) + "\n…（结果过长，已截断）" : content });
    } else {
      out.push(msg);
    }
  }
  return out;
}
