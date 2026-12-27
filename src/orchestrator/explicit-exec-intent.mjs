// Conservative explicit-command detection for the chat tool loop.
//
// A message forces a real workspace_exec call in this turn only when it is
// unambiguously an instruction to run an identifiable command:
//   1. a bare command line (optionally `$ `-prefixed, backticked, or fenced),
//      e.g. `git branch`;
//   2. several bare command lines, one per line;
//   3. an explicit run verb immediately followed by one such command,
//      e.g. `执行 git branch`, `帮我跑一下 \`git status\``, `run git log -5`.
// The command must start with an allowlisted binary (or the wrangler deploy /
// rollback form, which the approval gate handles) and pass the same batch
// validation workspace_exec applies, except deployment commands.
//
// Anything else is ordinary chat and never forces a tool: questions or
// explanation requests (为什么/什么意思/解释/how/why, trailing ?/？),
// negations (不要/别/不用), hypotheticals (如果/假设), commands merely
// mentioned inside prose, and run verbs without an identifiable command
// (运行测试) all return null. When in doubt, do not force.
import { ALLOWED_BINARIES, validateCommandBatch } from "../workspace/command-policy.mjs";
import { isDeploymentCommand } from "./command-confirmation.mjs";

const BINARY_RE = new RegExp("^(?:" + [...ALLOWED_BINARIES, "wrangler", "npx"].join("|") + ")(?:\\s|$)");
const DISCUSSION_RE = /(?:为什么|什么意思|解释|说明一下|讲讲|怎么|如何|怎样|区别|原理|不要|别执行|别跑|不用|不需要|禁止|如果|假如|假设|\b(?:what|why|how|explain|meaning)\b)/i;
const RUN_VERB_RE = /^(?:请|帮我|麻烦你?|劳驾)?\s*(?:执行|运行|跑一下|跑一遍|跑|run|execute)\s*(?:一下|一遍|命令|command)?\s*[:：]?\s*/i;
const TRAILING_RE = /\s*(?:看看|一下|吧|。|！|!|\.)?\s*$/;

function cleanCommand(raw) {
  let text = String(raw || "").trim();
  text = text.replace(/^```(?:bash|sh|shell)?\s*\n?/i, "").replace(/\n?```\s*$/, "").trim();
  text = text.replace(/^`+|`+$/g, "").trim();
  text = text.replace(/^\$\s+/, "").trim();
  return text;
}

function isRunnableCommand(command) {
  if (!command || command.length > 512 || !BINARY_RE.test(command)) return false;
  if (isDeploymentCommand(command)) return true;
  return validateCommandBatch([command]).ok;
}

// Returns { commands: [...] } for an explicit execution instruction, else null.
export function parseExplicitExecIntent(message) {
  const raw = String(message || "").trim();
  if (!raw || raw.length > 4096) return null;
  if (/[?？]\s*$/.test(raw) || DISCUSSION_RE.test(raw)) return null;

  const verbMatch = raw.match(RUN_VERB_RE);
  if (verbMatch && verbMatch[0].trim()) {
    const rest = cleanCommand(raw.slice(verbMatch[0].length).replace(TRAILING_RE, ""));
    if (rest && !rest.includes("\n") && isRunnableCommand(rest)) return { commands: [rest] };
    return null;
  }

  const lines = cleanCommand(raw).split(/\r?\n/).map((line) => cleanCommand(line.replace(TRAILING_RE, ""))).filter(Boolean);
  if (!lines.length || lines.length > 20) return null;
  if (lines.every(isRunnableCommand)) return { commands: lines };
  return null;
}
