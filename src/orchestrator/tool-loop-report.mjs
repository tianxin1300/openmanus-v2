// Explicit-command narration + slim report-round decisions for the tool loop.
import { buildFailureReport, humanToolLabel, writeEvidenceFromToolResult } from "./write-report.mjs";

// Human one-liner the server streams before running an explicit command, so
// the user sees intent immediately instead of waiting on a forced model round.
export function explicitNarration(commands = [], fileWrites = []) {
  const list = (Array.isArray(commands) ? commands : []).map((c) => String(c).trim()).filter(Boolean);
  const writes = (Array.isArray(fileWrites) ? fileWrites : []).filter((w) => w?.path);
  if (writes.length) {
    return "好，我来新建 " + writes.map((w) => "`" + w.path + "`").join("、")
      + "。先给你看一张确认卡，你批准后我再动手。";
  }
  if (list.length === 1) {
    const cmd = list[0];
    if (/^git\s+branch(\s|$)/.test(cmd) && !/\s-[dD]\b|\s--delete\b/.test(cmd)) return "好，我查一下当前分支。";
    if (/^git\s+status\b/.test(cmd)) return "好，我看一下工作区状态。";
    if (/^git\s+log\b/.test(cmd)) return "好，我看一下最近的提交。";
    if (/^git\s+diff\b/.test(cmd)) return "好，我看一下改动。";
    return "好，我来处理这一步。";
  }
  return "好，我来处理这几步。";
}

// A landed write in the tool messages means the next round only
// reports: no tools are mounted for it, whatever the model asks for.
export function hasLandedWrite(messages = []) {
  return (Array.isArray(messages) ? messages : []).some((m) => {
    if (m?.role !== "tool") return false;
    try { return Boolean(writeEvidenceFromToolResult(JSON.parse(String(m.content || "")))); } catch { return false; }
  });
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

// Human fallback when the model returns no final text after tools ran
// (e.g. a slim report round hallucinates tool_calls, which the loop
// ignores, with empty text; or the round budget runs out mid-task). The
// reply must still tell the user what was actually done — never a
// machine-toned "model returned no summary" line. A single successful
// workspace_exec also surfaces its plain output, which is the answer the
// user asked the command for.
export function fallbackReplyAfterTools({ executedCalls = [], narration = "" } = {}) {
  const calls = (Array.isArray(executedCalls) ? executedCalls : [])
    .filter((call) => call && !call.deduplicated && !call.regrouped);
  const done = calls.filter((call) => !call.awaitingApproval);
  const awaiting = calls.filter((call) => call.awaitingApproval);
  const prefix = narration ? narration + "\n\n" : "";
  if (!done.length && !awaiting.length) {
    return prefix + buildFailureReport({
      what: "这一步没做成：我没有真正动手。",
      repoChanged: false,
      next: "再发一次，我接着处理。",
    });
  }
  const succeeded = done.filter((call) => call.ok);
  const failed = done.filter((call) => !call.ok);
  if (awaiting.length && !done.length) return prefix + "已经整理好了，等你确认后我再动手。";
  if (failed.length && !succeeded.length) {
    return prefix + buildFailureReport({
      what: "这一步没做成。",
      repoChanged: false,
      next: "点重试，我会从这一步接着来；如果还是不行，把要求换个说法再发一次。",
    });
  }
  const prCall = succeeded.find((call) => call.tool === "get_pr" && call.result);
  if (prCall) {
    try {
      const parsed = JSON.parse(String(prCall.result));
      const num = parsed.number || parsed.pr_number;
      const state = parsed.merged ? "已合并" : parsed.state === "closed" ? "已关闭" : parsed.state === "open" ? "开启中" : "";
      if (num && state) return prefix + "已真实执行：PR #" + num + " 现在是" + state + "状态。";
    } catch {}
  }
  const only = done.length === 1 ? done[0] : null;
  const output = only?.ok && only.tool === "workspace_exec"
    ? String(only.result || "").trim().slice(0, 300) : "";
  const head = prefix + "已经做完了。";
  if (output && !output.includes("\n")) return head + "结果是 " + output + (/[。.!！?？]$/.test(output) ? "" : "。");
  if (output) return head + "\n结果是：\n" + output;
  return head + "细节都在上面的记录里，需要我接着往下看的话，直接说一声。";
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
