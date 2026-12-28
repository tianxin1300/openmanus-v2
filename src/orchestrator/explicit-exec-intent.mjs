// Conservative explicit-command detection for the chat tool loop.
//
// A message forces a real workspace_exec call in this turn only when it is
// unambiguously an instruction to run an identifiable command:
//   1. a bare command line (optionally `$ `-prefixed, backticked, or fenced),
//      e.g. `git branch`;
//   2. several bare command lines, one per line;
//   3. an explicit run verb immediately followed by one such command,
//      e.g. `执行 git branch`, `帮我跑一下 \`git status\``, `run git log -5`;
//   4. an explicit write batch creating exactly one new text file with a
//      single quoted line of content, optionally followed by one fixed
//      read-only git tail command, e.g.
//      `执行 workspace_exec 写批：在任务分支创建文件 docs/a.md，内容一行 "hi"，然后 git status`.
// The command must start with an allowlisted binary (or the wrangler deploy /
// rollback form, which the approval gate handles) and pass the same batch
// validation workspace_exec applies, except deployment commands.
//
// Anything else is ordinary chat and never forces a tool: questions or
// explanation requests (为什么/什么意思/解释/how/why, trailing ?/？),
// negations (不要/别/不用), hypotheticals (如果/假设), commands merely
// mentioned inside prose, and run verbs without an identifiable command
// (运行测试) all return null. The write-batch template is fully anchored:
// multiple files, overwriting, deleting, extra clauses, a non-fixed tail
// command, an unsafe path, or content carrying quotes/backslash/$/backtick/
// semicolon all return null and fall back to the model. When in doubt, do
// not force.
import { ALLOWED_BINARIES, validateCommandBatch } from "../workspace/command-policy.mjs";
import { isDeploymentCommand } from "./command-confirmation.mjs";

const BINARY_RE = new RegExp("^(?:" + [...ALLOWED_BINARIES, "wrangler", "npx"].join("|") + ")(?:\\s|$)");
const DISCUSSION_RE = /(?:为什么|什么意思|解释|说明一下|讲讲|怎么|如何|怎样|区别|原理|不要|别执行|别跑|不用|不需要|禁止|如果|假如|假设|\b(?:what|why|how|explain|meaning)\b)/i;
const RUN_VERB_RE = /^(?:请|帮我|麻烦你?|劳驾)?\s*(?:执行|运行|跑一下|跑一遍|跑|run|execute)\s*(?:一下|一遍|命令|command)?\s*[:：]?\s*/i;
const TRAILING_RE = /\s*(?:看看|一下|吧|。|！|!|\.)?\s*$/;

// Text-file extensions a synthesized new-file write may target. Anything
// else (binaries, extensionless files, dotfiles) goes back to the model.
const TEXT_EXT_RE = /\.(?:md|markdown|mdx|txt|json|ya?ml|toml|csv|log|html|css|mjs|cjs|js|ts|tsx|jsx|py|sh|sql)$/i;
const WRITE_BATCH_TAIL_COMMANDS = new Set(["git status", "git status --porcelain", "git diff", "git branch", "git branch --show-current"]);
// Anchored write-batch template with the harmless phrasing variants real
// users actually send (2026-12-28 01:22 retest: a near-miss variant fell
// back to the model, which split the batch and no card was generated):
// optional run/write-batch prefix, 创建/新建/写入文件 <path>, 内容一行
// "<content>" (any paired quote), optional ，然后(执行) <fixed tail>.
// Still anchored: extra clauses, multiple files, unsafe paths and
// non-fixed tails return null and fall back to the model.
// Content may be quoted, backticked, or bare (内容一行 exec loop probe
// 2026-12-27，然后 git status): the 08:44 retest sent a near-miss
// variant, the anchored template missed, and the model fragmented the
// batch into create_file. Bare content runs to the ，然后 tail or EOL.
// Optional trailing report clause (09:08 retest: the trigger sentence
// sent in an old conversation carried a reporting tail, the anchored
// template missed, and the model path burned 74s into a bare failure).
// Reporting asks change nothing about the batch, so they are accepted
// and dropped; any other extra clause still falls back to the model.
const REPORT_TAIL_RE = String.raw`(?:[，,、;；]?\s*(?:批准后|执行后|完成后|完了)?\s*(?:请)?\s*(?:回报|汇报|报告|告诉我|回显|显示)\s*(?:实际)?\s*(?:分支|branch)?\s*(?:和|与|\+|、)?\s*(?:SHA|sha|提交)?\s*(?:和|与|\+|、)?\s*(?:分支|branch)?)?`;
const WRITE_BATCH_RE = new RegExp(String.raw`^(?:请|帮我|麻烦你?)?\s*(?:(?:执行|运行|跑一下|跑)\s*)?(?:workspace_exec\s*)?(?:写批\s*[:：]?\s*)?(?:在任务分支(?:上)?\s*)?(?:创建|新建|写入)文件\s+` + "`?([A-Za-z0-9_.\\-/]+)`?" + String.raw`\s*[，,、]?\s*内容(?:一行|是|为)?\s*[:：]?\s*(?:"([^"\n]*)"|“([^”\n]*)”|'([^'\n]*)'|‘([^’\n]*)’|` + "`([^`\\n]*)`" + String.raw`|([^，,、;；\n]+?))\s*(?:[，,、;；]\s*然后\s*(?:执行|运行|跑)?\s*(git\s+(?:status|diff|branch)(?:\s+--show-current|\s+--porcelain)?))?` + REPORT_TAIL_RE + String.raw`\s*[。！!]?\s*$`);

// Write-batch intent, broader than the anchored template: the user said
// 写批/workspace_exec 写批, or asked to create/write a file AND run a
// command in the same turn. Under this intent single-file write tools
// (create_file etc.) are hidden from the model and rejected server-side;
// the whole batch must go through one workspace_exec call.
export function hasWriteBatchIntent(message) {
  const raw = String(message || "");
  if (/写批/.test(raw)) return true;
  const writesFile = /(?:创建|新建|写入|写|修改|更新|编辑)(?:一个|个)?文件|create\s+(?:a\s+)?file|(?:创建|新建|写入|修改)\s+`?[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]+/i.test(raw);
  // Single-file CREATE alone is one write batch (2026-12-28 14:30
  // retest: batch_patch card failed on the missing file, then a
  // create_file card followed — two cards for one new file). Hiding
  // single-file tools forces one workspace_exec fileWrites card.
  const createsFile = /(?:创建|新建)(?:一个|个)?文件|create\s+(?:a\s+)?file|(?:创建|新建)(?:一个|个)?\s*`?[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]+/i.test(raw);
  if (createsFile) return true;
  const runsCommand = /git\s+(?:status|diff|branch)\b|然后\s*(?:执行|运行|跑)|workspace_exec|跑一下|执行一下/i.test(raw);
  if (writesFile && runsCommand) return true;
  // Branch + file write in one instruction is one dependent batch
  // (2026-12-28 13:13 retest: 建分支+改文件 split into create_branch
  // then batch_patch cards; the branch the model created was not the
  // server branch the write targeted, so the write 404'd). The branch
  // is a server fact created before the write executes — never a
  // separate model step — so this intent hides single-file tools too.
  const branchWork = /(?:新建|创建|建)(?:一个|个)?分支|在(?:任务)?分支(?:上)?(?:创建|新建|写入|修改)|create\s+(?:a\s+)?branch/i.test(raw);
  return branchWork && (writesFile || /(?:创建|新建|写入|修改|更新|编辑)/.test(raw));
}

export const SINGLE_FILE_WRITE_TOOLS = new Set([
  "create_file", "update_file", "patch_file", "delete_file", "move_file", "batch_patch",
]);

// Tools the model never needs: the task branch is server-generated and
// server-created (invariant 1/2), so create_branch is hidden from the
// model in every task turn and rejected server-side if emitted anyway.
// It stays in the 79-tool MCP catalog for server-side use.
export const SERVER_BRANCH_TOOLS = new Set(["create_branch"]);

export function isValidExplicitFileWrite(write) {
  const path = typeof write?.path === "string" ? write.path : "";
  const content = typeof write?.content === "string" ? write.content : null;
  if (!path || path.length > 200 || path.startsWith("/") || path.includes("\\")) return false;
  if (!TEXT_EXT_RE.test(path)) return false;
  // Relative path only: no dot segments (covers .., ., and dotfiles /
  // .github-style hidden directories), no empty segments.
  if (path.split("/").some((seg) => !seg || seg.startsWith("."))) return false;
  if (content === null || !content.length || content.length > 200) return false;
  if (/["'“”‘’\\$`;]/.test(content) || /[\r\n\0]/.test(content)) return false;
  return true;
}

export function validateExplicitFileWrites(fileWrites) {
  if (!Array.isArray(fileWrites) || fileWrites.length !== 1) return null;
  const [write] = fileWrites;
  if (!write || typeof write !== "object" || Object.keys(write).some((k) => !["path", "content"].includes(k))) return null;
  if (!isValidExplicitFileWrite(write)) return null;
  return [{ path: write.path, content: write.content }];
}

// Parse the anchored write-batch template. Returns the synthesized
// workspace_exec shape { commands, fileWrites, source } or null. The file
// content itself never becomes a shell command (commands cannot write file
// content: redirection/printf are policy-blocked); it rides as fileWrites
// and is turned into a patch blob only after approval. With no explicit
// tail command, `git status` carries the batch so the approved patch has a
// command batch to execute with.
function parseExplicitWriteBatch(raw) {
  const match = raw.match(WRITE_BATCH_RE);
  if (!match) return null;
  const path = match[1].replace(/^`+|`+$/g, "");
  const content = (match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? match[7] ?? "").trim();
  const fileWrites = validateExplicitFileWrites([{ path, content }]);
  if (!fileWrites) return null;
  const tail = match[8] ? match[8].replace(/\s+/g, " ") : "git status";
  if (!WRITE_BATCH_TAIL_COMMANDS.has(tail)) return null;
  return { commands: [tail], fileWrites, source: "explicit_write_batch" };
}

// A model that splits a write batch often expresses the file write as
// `echo "<line>" > path`, which command policy blocks (redirection). The
// intent is unambiguous and the content is a literal, so the server
// converts it to the same validated fileWrites shape the explicit
// template produces instead of rejecting the whole batch into no card.
// Anything else (append >>, variables, pipes, multi-line) stays blocked.
export function parseEchoFileWrite(command) {
  const match = String(command || "").trim().match(/^echo\s+(?:"([^"\n]*)"|'([^'\n]*)'|([A-Za-z0-9][A-Za-z0-9 _.\-]*?))\s*>\s*`?([A-Za-z0-9_.\-/]+)`?\s*$/);
  if (!match) return null;
  const content = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  const writes = validateExplicitFileWrites([{ path: match[4], content }]);
  return writes ? writes[0] : null;
}

// Model-expressed fileWrites (invariant 2): the model states intent as
// {path, content}; branch/repo/SHA stay server facts. Content may be
// multi-line code; paths stay relative, no traversal, no .git internals.
export function validateModelFileWrites(fileWrites) {
  if (!Array.isArray(fileWrites) || !fileWrites.length || fileWrites.length > 20) return null;
  const out = [];
  for (const write of fileWrites) {
    if (!write || typeof write !== "object" || Object.keys(write).some((k) => !["path", "content"].includes(k))) return null;
    const path = typeof write.path === "string" ? write.path.trim() : "";
    const content = typeof write.content === "string" ? write.content : null;
    if (!path || path.length > 200 || path.startsWith("/") || path.includes("\\") || content === null || content.length > 20000 || content.includes("\0")) return null;
    const segs = path.split("/");
    if (segs.some((seg) => !seg || seg === "." || seg === ".." || seg === ".git")) return null;
    if (out.some((w) => w.path === path)) return null;
    out.push({ path, content });
  }
  return out;
}

// Command-layer file writes a model emits when it cannot express
// fileWrites (09:08: redirection blocked, model detoured to python).
// Literal path+content forms converge server-side into fileWrites so
// the batch cards once instead of looping through policy rejections:
// echo/printf > path, cat > path <<EOF, tee path <<< "x",
// python -c open(path,'w').write(content), node -e writeFileSync.
export function parseCommandFileWrite(command) {
  const cmd = String(command || "").trim();
  const echo = parseEchoFileWrite(cmd);
  if (echo) return echo;
  let m = cmd.match(/^printf\s+(?:"([^"\n]*)"|'([^'\n]*)')\s*>\s*`?([A-Za-z0-9_.\-/]+)`?\s*$/);
  if (m) {
    const content = (m[1] ?? m[2] ?? "").replace(/\\n/g, "\n").replace(/\n$/, "");
    const writes = validateModelFileWrites([{ path: m[3], content }]);
    return writes ? writes[0] : null;
  }
  m = cmd.match(/^cat\s*>\s*`?([A-Za-z0-9_.\-/]+)`?\s*<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*\n([\s\S]*?)\n\2\s*$/);
  if (m) {
    const writes = validateModelFileWrites([{ path: m[1], content: m[3] }]);
    return writes ? writes[0] : null;
  }
  m = cmd.match(/^tee\s+`?([A-Za-z0-9_.\-/]+)`?\s*<<<\s*(?:"([^"\n]*)"|'([^'\n]*)')\s*$/);
  if (m) {
    const writes = validateModelFileWrites([{ path: m[1], content: m[2] ?? m[3] ?? "" }]);
    return writes ? writes[0] : null;
  }
  m = cmd.match(/^(?:python3?|py)\s+-c\s+(?:"([\s\S]*)"|'([\s\S]*)')\s*$/);
  if (m) {
    const code = m[1] ?? m[2] ?? "";
    const open = code.match(/open\(\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*,\s*(?:"w"|'w'|"a"|'a')\s*\)\s*(?:\.write\(\s*(?:"([^"\n]*)"|'([^'\n]*)')\s*\))?/)
      || code.match(/Path\(\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*\)\.write_text\(\s*(?:"([^"\n]*)"|'([^'\n]*)')\s*\)/);
    if (open) {
      const content = (open[3] ?? open[4] ?? "").replace(/\\n/g, "\n").replace(/\n$/, "");
      const writes = validateModelFileWrites([{ path: open[1] ?? open[2], content }]);
      return writes ? writes[0] : null;
    }
    return null;
  }
  m = cmd.match(/^node\s+(?:-e|--eval)\s+(?:"([\s\S]*)"|'([\s\S]*)')\s*$/);
  if (m) {
    const code = m[1] ?? m[2] ?? "";
    const write = code.match(/writeFileSync\(\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*,\s*(?:"([^"\n]*)"|'([^'\n]*)')\s*\)/);
    if (write) {
      const content = (write[3] ?? write[4] ?? "").replace(/\\n/g, "\n").replace(/\n$/, "");
      const writes = validateModelFileWrites([{ path: write[1] ?? write[2], content }]);
      return writes ? writes[0] : null;
    }
  }
  return null;
}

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

// Returns { commands: [...] } (plus fileWrites/source for a write batch)
// for an explicit execution instruction, else null.
export function parseExplicitExecIntent(message) {
  // Strip transport/markdown noise that carries no intent: zero-width
  // characters, bold markers, escaped underscores, a wrapping code fence.
  const raw = String(message || "")
    .replace(/[​‌‍﻿]/g, "")
    .replace(/\\_/g, "_")
    .replace(/\*\*/g, "")
    .trim()
    .replace(/^```(?:bash|sh|shell|text)?\s*\n?/i, "").replace(/\n?```\s*$/, "").trim();
  if (!raw || raw.length > 4096) return null;
  if (/[?？]\s*$/.test(raw)) return null;
  // The anchored write-batch template is checked before the discussion
  // filter: its anchor already excludes negations, conditionals, questions
  // and extra clauses outside the quoted content, and the content is a
  // literal file line, never an instruction.
  const writeBatch = parseExplicitWriteBatch(raw);
  if (writeBatch) return writeBatch;
  if (DISCUSSION_RE.test(raw)) return null;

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
