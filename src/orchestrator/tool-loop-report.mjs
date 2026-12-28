// Explicit-command narration + slim report-round decisions for the tool loop.
import { humanToolLabel } from "./write-report.mjs";

// Human one-liner the server streams before running an explicit command, so
// the user sees intent immediately instead of waiting on a forced model round.
export function explicitNarration(commands = [], fileWrites = []) {
  const list = (Array.isArray(commands) ? commands : []).map((c) => String(c).trim()).filter(Boolean);
  const writes = (Array.isArray(fileWrites) ? fileWrites : []).filter((w) => w?.path);
  if (writes.length) {
    const w = writes[0];
    return "好，我把创建文件 " + w.path + "（内容一行「" + w.content + "」）和 " + list.join("、") + " 打成一批，先弹批准卡，你批准后我再在任务分支执行。";
  }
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

// Human fallback when the model returns no final text after tools ran
// (e.g. a slim report round hallucinates tool_calls, which the loop
// ignores, with empty text; or the round budget runs out mid-task). The
// reply must still tell the user what was actually done — never a
// machine-toned "model returned no summary" line. A single successful
// workspace_exec also surfaces its plain output, which is the answer the
// user asked the command for.
export function fallbackReplyAfterTools({ executedCalls = [], narration = "" } = {}) {
  // Server-event-driven narration only: a call counts as executed solely
  // when its recorded outcome is ok. Rejected/failed calls are reported
  // as NOT executed (2026-12-28 01:22: blocked mkdir/echo/git status were
  // narrated as "我已经执行了…但没跑通", contradicting the provider
  // failure note in the same reply).
  const calls = (Array.isArray(executedCalls) ? executedCalls : []).filter((call) => call && !call.deduplicated);
  const done = calls.filter((call) => !call.awaitingApproval);
  const awaiting = calls.filter((call) => call.awaitingApproval);
  const prefix = narration ? narration + "\n\n" : "";
  if (!done.length && !awaiting.length) return prefix + "这一步没有真正执行，你再发一次，我接着处理。";
  const describe = (call) => {
    const cmds = (Array.isArray(call.args?.commands) ? call.args.commands : [])
      .map((c) => String(c).trim()).filter(Boolean);
    if (cmds.length) return "`" + cmds.join("`、`") + "`";
    if (call.args?.pr_number) return "PR #" + call.args.pr_number + " 查询";
    return humanToolLabel(call.tool);
  };
  const succeeded = done.filter((call) => call.ok);
  const failed = done.filter((call) => !call.ok);
  const parts = [];
  if (succeeded.length) parts.push("已真实执行：" + succeeded.slice(0, 3).map(describe).join("，") + (succeeded.length > 3 ? "，等 " + succeeded.length + " 步" : "") + "。");
  if (failed.length) parts.push("没有执行成功：" + failed.slice(0, 3).map(describe).join("，") + "（被拒绝或失败，未产生仓库改动，也没有生成审批卡）。");
  if (awaiting.length) parts.push("还有 " + awaiting.length + " 步在等待批准，尚未执行。");
  if (!succeeded.length && failed.length) parts.unshift("这批没有跑起来。");
  const head = prefix + parts.join("");
  const only = done.length === 1 ? done[0] : null;
  const output = only?.ok && only.tool === "workspace_exec"
    ? String(only.result || "").trim().slice(0, 300) : "";
  if (output && !output.includes("\n")) return head + "结果是 " + output + (/[。.!！?？]$/.test(output) ? "" : "。") + "需要我接着往下看的话，直接说一声。";
  if (output) return head + "\n结果是：\n" + output + "\n需要我接着往下看的话，直接说一声。";
  return head + "细节都在这轮的执行记录里，需要我接着往下看的话，直接说一声。";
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
