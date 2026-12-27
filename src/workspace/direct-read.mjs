// Server-side rewrite of read-only workspace_exec batches to direct GitHub
// API tools (via my-github-mcp). Strict per-command whitelist: if every
// command maps, the batch runs direct (no Runner checkout); if any command
// does not map, the whole batch falls back to the Runner unchanged. Known
// dangerous flags / sensitive paths are rejected outright, never fallen back
// to a Runner that would execute them.
import { tokenizeCommand } from "./command-policy.mjs";

export const DIRECT_OUTPUT_MAX_CHARS = 20000;
export const DIRECT_BATCH_MAX_CHARS = 40000;
const MAX_LINES = 400;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const SENSITIVE_SEGMENT_RE = /^(\.env(\..*)?|\.git|\.ssh|\.aws|\.npmrc|\.git-credentials|id_rsa.*|id_ed25519.*|.*\.(pem|key|p12|pfx)|credentials(\..*)?|secrets?(\..*)?)$/i;
const DANGEROUS_FLAG_RE = /^(--output|--ext-diff|--textconv|--exec|--upload-pack|--receive-pack|-c|--config|--open-files-in-pager|--paginate|-O|--follow|--source)(=.*)?$/;

function validRef(ref) {
  const r = String(ref || "");
  return REF_RE.test(r) && !r.includes("..") && !r.includes("//") && !r.endsWith("/") && !r.endsWith(".lock");
}
function validPath(path, { allowRoot = false } = {}) {
  const p = String(path ?? "");
  if (!p || p === ".") return allowRoot ? "" : null;
  if (p.startsWith("/") || p.startsWith("~") || p.includes("\\") || p.includes("\0")) return null;
  const clean = p.replace(/\/+$/, "");
  const segments = clean.split("/");
  if (segments.some((s) => !s || s === "." || s === ".." || SENSITIVE_SEGMENT_RE.test(s))) return null;
  if (!/^[A-Za-z0-9._\-/ ]+$/.test(clean)) return null;
  return clean;
}
const unmappable = (reason) => ({ ok: false, blocked: false, reason });
const blocked = (reason) => ({ ok: false, blocked: true, reason });
const step = (command, tool, args, format, extra = {}) => ({ ok: true, step: { command, tool, args, format, ...extra } });

function splitFlags(rest, allowed, { valueFlags = {} } = {}) {
  const flags = new Set();
  const values = {};
  const positional = [];
  const dashPositional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--") { dashPositional.push(...rest.slice(i + 1)); break; }
    if (!arg.startsWith("-") || arg === "-") { positional.push(arg); continue; }
    if (DANGEROUS_FLAG_RE.test(arg)) return { blocked: "dangerous_flag:" + arg.split("=")[0] };
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (Object.hasOwn(valueFlags, name)) {
      const v = eq > 0 ? arg.slice(eq + 1) : rest[++i];
      if (v === undefined) return { error: "flag_value_missing:" + name };
      values[valueFlags[name]] = v;
      continue;
    }
    // Combined short flags, e.g. ls -la, git log -5 handled by caller regex.
    if (/^-[a-zA-Z]+$/.test(arg) && [...arg.slice(1)].every((c) => allowed.has("-" + c))) {
      for (const c of arg.slice(1)) flags.add("-" + c);
      continue;
    }
    if (!allowed.has(name) || eq > 0) return { error: "flag_not_allowlisted:" + name };
    flags.add(name);
  }
  return { flags, values, positional, dashPositional };
}
const intIn = (v, min, max) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

function mapGit(command, args, ctx) {
  const [sub, ...rest] = args;
  const { repo, branch } = ctx;
  if (sub === "branch") {
    const parsed = splitFlags(rest, new Set(["-a", "--all", "-r", "--remotes", "-l", "--list", "-v", "-vv", "--verbose", "--no-color", "--show-current"]));
    if (parsed.blocked) return blocked(parsed.blocked);
    if (parsed.error || parsed.positional.length || parsed.dashPositional.length) return unmappable(parsed.error || "git_branch_positional");
    if (parsed.flags.has("--show-current")) {
      if (parsed.flags.size > 1) return unmappable("git_branch_flag_mix");
      return step(command, "get_branch", { repo, branch }, "branch_current");
    }
    return step(command, "list_branches", { repo, per_page: 100 }, "branch_list", { verbose: parsed.flags.has("-v") || parsed.flags.has("-vv") || parsed.flags.has("--verbose") });
  }
  if (sub === "rev-parse") {
    const parsed = splitFlags(rest, new Set(["--abbrev-ref", "--short", "--verify"]));
    if (parsed.blocked) return blocked(parsed.blocked);
    const pos = [...parsed.positional, ...parsed.dashPositional];
    if (parsed.error || pos.length !== 1) return unmappable(parsed.error || "rev_parse_args");
    const ref = pos[0] === "HEAD" ? branch : parsed.positional[0];
    if (!validRef(ref) && !SHA_RE.test(ref)) return unmappable("rev_parse_ref");
    if (SHA_RE.test(ref) && !parsed.flags.has("--abbrev-ref")) {
      return step(command, "get_commit", { repo, ref }, "commit_sha", { short: parsed.flags.has("--short") });
    }
    return step(command, "get_branch", { repo, branch: ref }, parsed.flags.has("--abbrev-ref") ? "branch_current" : "branch_sha", { short: parsed.flags.has("--short") });
  }
  if (sub === "log") {
    let count = 20;
    const cleaned = [];
    for (const arg of rest) {
      const m = arg.match(/^-(\d{1,3})$/);
      if (m) { count = intIn(m[1], 1, 100); if (!count) return unmappable("log_count"); continue; }
      cleaned.push(arg);
    }
    const parsed = splitFlags(cleaned, new Set(["--oneline", "--no-color", "--decorate", "--no-decorate"]), { valueFlags: { "-n": "count", "--max-count": "count" } });
    if (parsed.blocked) return blocked(parsed.blocked);
    if (parsed.error) return unmappable(parsed.error);
    if (parsed.values.count !== undefined) { count = intIn(parsed.values.count, 1, 100); if (!count) return unmappable("log_count"); }
    let ref = branch;
    let path = null;
    const pos = parsed.positional;
    if (pos.length > 2) return unmappable("log_args");
    if (pos.length >= 1) {
      if (validRef(pos[0]) || SHA_RE.test(pos[0])) ref = pos[0] === "HEAD" ? branch : pos[0];
      else { path = validPath(pos[0]); if (!path) return blocked("log_path_invalid"); }
    }
    if (pos.length === 2) { path = validPath(pos[1]); if (!path) return blocked("log_path_invalid"); }
    if (parsed.dashPositional.length > 1) return unmappable("log_args");
    if (parsed.dashPositional.length === 1) { path = validPath(parsed.dashPositional[0]); if (!path) return blocked("log_path_invalid"); }
    return step(command, "list_commits", { repo, branch: ref, per_page: count, ...(path ? { path } : {}) }, "commit_list");
  }
  if (sub === "show") {
    const parsed = splitFlags(rest, new Set(["--stat", "--name-only", "--no-color", "--oneline"]));
    if (parsed.blocked) return blocked(parsed.blocked);
    const pos = [...parsed.positional, ...parsed.dashPositional];
    if (parsed.error || pos.length !== 1) return unmappable(parsed.error || "show_args");
    const target = pos[0];
    const colon = target.indexOf(":");
    if (colon > 0) {
      const ref = target.slice(0, colon) === "HEAD" ? branch : target.slice(0, colon);
      const path = validPath(target.slice(colon + 1));
      if (!path) return blocked("show_path_invalid");
      if (!validRef(ref) && !SHA_RE.test(ref)) return unmappable("show_ref");
      return step(command, "get_file_range", { repo, path, branch: ref, start_line: 1, end_line: MAX_LINES }, "file_range");
    }
    const ref = target === "HEAD" ? branch : target;
    if (!validRef(ref) && !SHA_RE.test(ref)) return unmappable("show_ref");
    return step(command, "get_commit", { repo, ref }, parsed.flags.has("--name-only") ? "commit_files" : "commit_show");
  }
  if (sub === "diff") {
    const parsed = splitFlags(rest, new Set(["--stat", "--name-only", "--name-status", "--no-color"]));
    if (parsed.blocked) return blocked(parsed.blocked);
    const pos = [...parsed.positional, ...parsed.dashPositional];
    if (parsed.error || pos.length !== 1) return unmappable(parsed.error || "diff_args");
    const range = pos[0];
    const m = range.match(/^(.+?)(\.\.\.?)(.+)$/);
    if (!m) return unmappable("diff_worktree_not_direct");
    const base = m[1] === "HEAD" ? branch : m[1];
    const head = m[3] === "HEAD" ? branch : m[3];
    if ((!validRef(base) && !SHA_RE.test(base)) || (!validRef(head) && !SHA_RE.test(head))) return unmappable("diff_refs");
    return step(command, "compare_commits", { repo, base, head }, parsed.flags.has("--name-only") ? "compare_files" : "compare");
  }
  return unmappable("git_subcommand_not_direct:" + sub);
}

function mapFileRead(command, bin, rest, ctx) {
  const { repo, branch } = ctx;
  if (bin === "ls") {
    const parsed = splitFlags(rest, new Set(["-a", "-l", "-1", "-h", "-F", "--all"]));
    if (parsed.blocked) return blocked(parsed.blocked);
    const pos = [...parsed.positional, ...parsed.dashPositional];
    if (parsed.error || pos.length > 1) return unmappable(parsed.error || "ls_args");
    const path = validPath(pos[0] ?? "", { allowRoot: true });
    if (path === null) return blocked("ls_path_invalid");
    return step(command, "list_directory", { repo, branch, ...(path ? { path } : {}) }, "directory", { long: parsed.flags.has("-l") });
  }
  if (bin === "cat" || bin === "head" || bin === "tail" || bin === "wc") {
    let count = bin === "cat" ? MAX_LINES : 10;
    const cleaned = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      const m = arg.match(/^-(\d{1,4})$/);
      if ((bin === "head" || bin === "tail") && m) { count = intIn(m[1], 1, MAX_LINES); if (!count) return unmappable("line_count"); continue; }
      if ((bin === "head" || bin === "tail") && (arg === "-n" || arg.startsWith("--lines"))) {
        const v = arg.includes("=") ? arg.split("=")[1] : rest[++i];
        count = intIn(v, 1, MAX_LINES);
        if (!count) return unmappable("line_count");
        continue;
      }
      cleaned.push(arg);
    }
    const allowed = bin === "wc" ? new Set(["-l"]) : new Set(["-n"]);
    const parsed = splitFlags(cleaned, allowed);
    if (parsed.blocked) return blocked(parsed.blocked);
    const pos = [...parsed.positional, ...parsed.dashPositional];
    if (parsed.error || pos.length !== 1) return unmappable(parsed.error || bin + "_args");
    if (bin === "wc" && !parsed.flags.has("-l")) return unmappable("wc_mode");
    const path = validPath(pos[0]);
    if (!path) return blocked(bin + "_path_invalid");
    if (bin === "tail") return step(command, "get_file_range", { repo, path, branch, start_line: 1, end_line: 1 }, "file_tail", { count });
    if (bin === "wc") return step(command, "get_file_range", { repo, path, branch, start_line: 1, end_line: 1 }, "file_wc", { path });
    return step(command, "get_file_range", { repo, path, branch, start_line: 1, end_line: count }, "file_range");
  }
  if (bin === "echo") {
    const parsed = splitFlags(rest, new Set(["-n"]));
    if (parsed.blocked) return blocked(parsed.blocked);
    if (parsed.error) return unmappable(parsed.error);
    return step(command, null, {}, "echo", { text: [...parsed.positional, ...parsed.dashPositional].join(" ") });
  }
  return unmappable("binary_not_direct:" + bin);
}

export function planDirectReadBatch(commands, { repo = "", branch = "main" } = {}) {
  if (!Array.isArray(commands) || !commands.length) return unmappable("commands_required");
  if (!repo) return unmappable("repo_required");
  const ctx = { repo, branch: branch || "main" };
  const steps = [];
  for (const raw of commands) {
    const command = String(raw || "").trim();
    const parsed = tokenizeCommand(command);
    if (!parsed.ok || !parsed.tokens.length) return unmappable("command_parse_failed");
    const [bin, ...rest] = parsed.tokens;
    if (rest.some((a) => DANGEROUS_FLAG_RE.test(a))) return blocked("dangerous_flag:" + rest.find((a) => DANGEROUS_FLAG_RE.test(a)).split("=")[0]);
    const mapped = bin === "git" ? mapGit(command, rest, ctx) : mapFileRead(command, bin, rest, ctx);
    if (!mapped.ok) return mapped;
    steps.push(mapped.step);
  }
  return { ok: true, steps };
}

function parseToolResult(raw) {
  if (raw?.structuredContent && typeof raw.structuredContent === "object") return raw.structuredContent;
  const text = raw?.content?.find((item) => item?.type === "text")?.text;
  if (typeof text === "string") {
    try { return JSON.parse(text); } catch { return { text }; }
  }
  if (raw?.isError) throw new Error("direct_tool_error");
  return raw ?? null;
}
const clipText = (text, max = DIRECT_OUTPUT_MAX_CHARS) => {
  const s = String(text ?? "");
  const lines = s.split("\n");
  const clipped = lines.length > MAX_LINES ? lines.slice(0, MAX_LINES).join("\n") + "\n[truncated: " + lines.length + " lines total]" : s;
  return clipped.length > max ? clipped.slice(0, max) + "\n[truncated]" : clipped;
};
const subject = (msg) => String(msg || "").split("\n")[0].slice(0, 200);

export function formatDirectStep(stepDef, data, ctx = {}) {
  const branch = ctx.branch || "main";
  switch (stepDef.format) {
    case "echo": return stepDef.text || "";
    case "branch_current": return String(data?.name || branch);
    case "branch_sha": { const sha = String(data?.commit?.sha || ""); return stepDef.short ? sha.slice(0, 7) : sha; }
    case "commit_sha": { const sha = String(data?.sha || ""); return stepDef.short ? sha.slice(0, 7) : sha; }
    case "branch_list": {
      const list = Array.isArray(data) ? data : (data?.branches || []);
      return list.slice(0, 200).map((b) => {
        const name = String(b?.name || b || "");
        const mark = name === branch ? "* " : "  ";
        return mark + name + (stepDef.verbose && b?.commit?.sha ? " " + String(b.commit.sha).slice(0, 7) : "");
      }).join("\n");
    }
    case "commit_list": {
      const list = Array.isArray(data) ? data : (data?.commits || []);
      return list.map((c) => String(c?.sha || "").slice(0, 7) + " " + subject(c?.commit?.message || c?.message)).join("\n");
    }
    case "commit_show":
    case "commit_files": {
      const files = Array.isArray(data?.files) ? data.files : [];
      if (stepDef.format === "commit_files") return files.map((f) => String(f.filename || f.path || "")).join("\n");
      const head = ["commit " + String(data?.sha || ""), subject(data?.commit?.message || data?.message)].filter(Boolean).join("\n");
      const stat = files.map((f) => " " + String(f.filename || "") + " | +" + (f.additions ?? 0) + " -" + (f.deletions ?? 0)).join("\n");
      return clipText([head, stat].filter(Boolean).join("\n"));
    }
    case "compare":
    case "compare_files": {
      const files = Array.isArray(data?.files) ? data.files : [];
      if (stepDef.format === "compare_files") return files.map((f) => String(f.filename || f.path || "")).join("\n");
      const head = String(data?.status || "") + " ahead_by=" + (data?.ahead_by ?? "?") + " behind_by=" + (data?.behind_by ?? "?") + " files=" + files.length;
      const stat = files.slice(0, 200).map((f) => " " + String(f.filename || "") + " | +" + (f.additions ?? 0) + " -" + (f.deletions ?? 0)).join("\n");
      return clipText([head, stat].filter(Boolean).join("\n"));
    }
    case "directory": {
      const list = Array.isArray(data) ? data : (data?.entries || data?.items || []);
      return list.slice(0, 400).map((e) => {
        const name = String(e?.name || e?.path || e || "") + (e?.type === "dir" ? "/" : "");
        return stepDef.long ? String(e?.type || "file") + " " + (e?.size ?? "-") + " " + name : name;
      }).join("\n");
    }
    case "file_range": {
      const content = typeof data?.content === "string" ? data.content : String(data?.text || "");
      const note = data?.truncated || (Number(data?.total_lines) > Number(data?.end_line || 0))
        ? "\n[truncated: showing lines " + (data.start_line || 1) + "-" + (data.end_line || "?") + " of " + data.total_lines + "]" : "";
      return clipText(content) + note;
    }
    case "file_wc": return String(data?.total_lines ?? 0) + " " + (stepDef.path || "");
    default: return clipText(typeof data === "string" ? data : JSON.stringify(data ?? null));
  }
}

function headShaFrom(stepDef, data, branch) {
  if (stepDef.tool === "get_branch" && stepDef.args.branch === branch) return data?.commit?.sha || null;
  if (stepDef.tool === "list_branches" && Array.isArray(data)) return data.find((b) => b?.name === branch)?.commit?.sha || null;
  if (stepDef.tool === "list_commits" && stepDef.args.branch === branch && Array.isArray(data)) return data[0]?.sha || null;
  return null;
}

// Executes a planned batch through callTool(env, name, args, scope). A direct
// failure propagates: callers must not silently re-run on the Runner.
export async function executeDirectReadBatch({ env, plan, repo, branch, callTool, scope, signal = null }) {
  const started = Date.now();
  const outputs = [];
  const directTools = [];
  let headSha = null;
  for (const stepDef of plan.steps) {
    if (signal?.aborted) throw new Error("task_cancelled");
    if (!stepDef.tool) { outputs.push(formatDirectStep(stepDef, null, { branch })); continue; }
    directTools.push(stepDef.tool);
    let data = parseToolResult(await callTool(env, stepDef.tool, stepDef.args, scope));
    if (stepDef.format === "file_tail") {
      const total = Number(data?.total_lines) || 0;
      const start = Math.max(1, total - (stepDef.count || 10) + 1);
      data = total > 1
        ? parseToolResult(await callTool(env, "get_file_range", { ...stepDef.args, start_line: start, end_line: total }, scope))
        : data;
      outputs.push(clipText(typeof data?.content === "string" ? data.content : ""));
    } else {
      outputs.push(formatDirectStep(stepDef, data, { branch }));
    }
    headSha = headSha || headShaFrom(stepDef, data, branch);
  }
  if (!headSha) {
    const info = parseToolResult(await callTool(env, "get_branch", { repo, branch }, scope));
    headSha = info?.commit?.sha || null;
    directTools.push("get_branch");
  }
  const output = clipText(outputs.filter((o) => o !== "").join("\n"), DIRECT_BATCH_MAX_CHARS);
  return { output, headSha, directTools, downstreamMs: Date.now() - started };
}
