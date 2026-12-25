import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const CODE_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json"]);
const HARDCODE_RULES = [
  ["hardcoded-account", /\btianxin1300\b/i],
  ["hardcoded-account", /\btianxinyuan881\b/i],
  ["hardcoded-callback-url", /https?:\/\/openmanus-v2\.[^\s"'`]+/i],
  ["hardcoded-repo-name", /\bopenmanus-gateway\b/i],
  ["hardcoded-repo-name", /\bopenmanus-v2\b/i],
  ["hardcoded-account-id", /\b09ed899db903b3657d82a62425f6afec\b/i],
  ["hardcoded-installation-id", /\b(?:193439823|[1-9]\d{7,11})\b/],
  ["hardcoded-owner-repo", /["'`](?!application\/|text\/|image\/|audio\/|video\/|multipart\/|bytes\/|openai\/|meta\/|nvidia\/|moonshotai\/)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+["'`]/],
];
const PATH_IGNORE_RE = /(?:^\.\/|\.\.\/|^\/|\.mjs$|\.js$|\.json$|^src\/|^frontend\/|^docs\/|^tests\/|^scripts\/|^api\/|^code\/|^refs\/|^tools\/)/;

export function parseApprovedFiles(prBody) {
  const text = String(prBody || "");
  const match = /^[ \t]*<!--\s*APPROVED_FILES_START\s*-->[ \t]*\r?\n([\s\S]*?)^[ \t]*<!--\s*APPROVED_FILES_END\s*-->[ \t]*$/m.exec(text);
  if (!match) return { found: false, files: [] };
  const files = match[1]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.replace(/^[-*]\s+/, "").replace(/^`|`$/g, "").trim())
    .filter(Boolean);
  return { found: true, files: [...new Set(files)] };
}

function sha256File(fullPath) {
  return createHash("sha256").update(readFileSync(fullPath)).digest("hex");
}

function listFilesRecursive(rootDir, relDir = "") {
  const abs = relDir ? join(rootDir, relDir) : rootDir;
  if (!existsSync(abs)) return [];
  const results = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) results.push(...listFilesRecursive(rootDir, rel));
    else if (entry.isFile()) results.push(rel.replace(/\\/g, "/"));
  }
  return results.sort();
}

export function checkFrontendFreeze({ repoRoot, baseline, changedFiles = [], approvedFiles = null }) {
  const errors = [];
  const frozen = baseline.frozenFiles || {};
  const allowlist = new Set(Object.keys(baseline.allowlist || {}));
  const currentFiles = listFilesRecursive(repoRoot, "frontend").map((f) => f);
  const currentSet = new Set(currentFiles);

  for (const [rel, expectedSha] of Object.entries(frozen)) {
    if (allowlist.has(rel)) continue;
    if (!currentSet.has(rel)) {
      errors.push(`FROZEN_DELETED ${rel} (expected sha256 ${expectedSha.slice(0, 12)})`);
      continue;
    }
    const actualSha = sha256File(join(repoRoot, rel));
    if (actualSha !== expectedSha) {
      errors.push(`FROZEN_MODIFIED ${rel} (baseline ${expectedSha.slice(0, 12)} != actual ${actualSha.slice(0, 12)})`);
    }
  }
  for (const rel of currentFiles) {
    if (!Object.hasOwn(frozen, rel) && !allowlist.has(rel)) {
      errors.push(`FROZEN_UNAPPROVED_NEW_FILE ${rel}`);
    }
  }
  if (approvedFiles) {
    const approvedSet = new Set(approvedFiles);
    for (const file of changedFiles) {
      if (allowlist.has(file) && !approvedSet.has(file)) {
        errors.push(`ALLOWLIST_UNDECLARED_CHANGE ${file} (must be declared in APPROVED_FILES block)`);
      }
    }
  }
  return errors;
}

export function checkPrFileList({ changedFiles, prBody }) {
  const parsed = parseApprovedFiles(prBody);
  if (!parsed.found) {
    return ["PR_APPROVED_FILES_MISSING: PR description must contain <!-- APPROVED_FILES_START --> ... <!-- APPROVED_FILES_END -->"];
  }
  if (!parsed.files.length) {
    return ["PR_APPROVED_FILES_EMPTY: APPROVED_FILES block contains no file paths"];
  }
  const approvedSet = new Set(parsed.files);
  const errors = [];
  for (const file of changedFiles) {
    if (!approvedSet.has(file)) errors.push(`PR_FILE_NOT_APPROVED ${file}`);
  }
  return errors;
}

export function checkFrontendChurn(numstatRows, addedFiles = []) {
  const errors = [];
  const added = new Set(addedFiles);
  for (const row of numstatRows) {
    if (!row.file.startsWith("frontend/")) continue;
    if (row.binary || added.has(row.file)) continue;
    if (row.additions > row.deletions * 2 && row.additions > 50) {
      errors.push(`FRONTEND_CHURN_EXCEEDED ${row.file}: +${row.additions} / -${row.deletions} (additions > 2 * deletions and > 50)`);
    }
  }
  return errors;
}

export function checkSrcHardcodes({ repoRoot, allowlist }) {
  const errors = [];
  const entries = Array.isArray(allowlist?.entries) ? allowlist.entries : [];
  const allowedKeys = new Set(entries.map((e) => `${e.file}::${e.rule}::${e.match}`));
  const files = listFilesRecursive(repoRoot, "src").filter((rel) => CODE_EXTS.has(extname(rel)));
  for (const rel of files) {
    const lines = readFileSync(join(repoRoot, rel), "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      for (const [rule, pattern] of HARDCODE_RULES) {
        const m = pattern.exec(trimmed);
        if (!m) continue;
        if (rule === "hardcoded-owner-repo") {
          const inner = m[0].slice(1, -1);
          if (PATH_IGNORE_RE.test(inner) || inner.includes("node:")) continue;
        }
        if (rule === "hardcoded-installation-id") {
          // Ignore obvious millisecond/hex constants and pure math/time expressions.
          if (/0x|timeout|ms|ttl|expires/i.test(trimmed)) continue;
        }
        const matchedAllowlist = entries.some((e) => {
          if (e.file !== rel || !trimmed.includes(e.match)) return false;
          if (e.rule === rule) return true;
          // Exact allowlisted callback URL literal also contains the worker name and account subdomain.
          return e.rule === "hardcoded-callback-url"
            && (rule === "hardcoded-account" || rule === "hardcoded-repo-name")
            && e.match.toLowerCase().includes(m[0].toLowerCase());
        });
        if (!matchedAllowlist && !allowedKeys.has(`${rel}::${rule}::${trimmed}`)) {
          errors.push(`SRC_HARDCODE ${rel}:${idx + 1} [${rule}] ${trimmed.slice(0, 140)}`);
        }
      }
    });
  }
  return errors;
}

function gitDiffData(repoRoot, baseRef) {
  const ref = baseRef ? (baseRef.startsWith("origin/") ? baseRef : `origin/${baseRef}`) : "HEAD~1";
  let target = ref;
  try {
    execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", target], { stdio: "ignore" });
  } catch {
    target = "HEAD~1";
  }
  const changedRaw = execFileSync("git", ["-C", repoRoot, "diff", "--name-only", `${target}...HEAD`], { encoding: "utf8" });
  const changedFiles = changedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const addedRaw = execFileSync("git", ["-C", repoRoot, "diff", "--name-only", "--diff-filter=A", `${target}...HEAD`], { encoding: "utf8" });
  const addedFiles = addedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const numstatRaw = execFileSync("git", ["-C", repoRoot, "diff", "--numstat", `${target}...HEAD`], { encoding: "utf8" });
  const numstatRows = numstatRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [addStr, delStr, ...rest] = line.split("\t");
      const binary = addStr === "-" || delStr === "-";
      return { additions: binary ? 0 : Number(addStr), deletions: binary ? 0 : Number(delStr), binary, file: rest.join("\t") };
    });
  return { changedFiles, addedFiles, numstatRows, baseResolved: target };
}

export function checkWranglerToml({ repoRoot, content = null }) {
  const fullPath = repoRoot ? join(repoRoot, "wrangler.toml") : "wrangler.toml";
  const text = content !== null ? String(content) : readFileSync(fullPath, "utf8");
  const py = [
    "import json, sys",
    "try:",
    "    import tomllib",
    "except ImportError:",
    "    sys.stderr.write('tomllib_unavailable')",
    "    sys.exit(2)",
    "data = tomllib.loads(sys.stdin.read())",
    "vars_obj = data.get('vars')",
    "if vars_obj is not None and not isinstance(vars_obj, dict):",
    "    sys.stderr.write('invalid_vars_table')",
    "    sys.exit(3)",
    "print(json.dumps({'ok': True, 'varsCount': len(vars_obj or {})}))",
  ].join("\n");
  try {
    execFileSync("python3", ["-c", py], { input: text, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    return [];
  } catch (err) {
    const detail = String(err?.stderr || err?.message || "toml_parse_failed").trim().split(/\r?\n/).pop();
    return [`WRANGLER_TOML_INVALID: ${detail}`];
  }
}

function main() {
  const repoRoot = resolve(process.cwd());
  const eventName = process.env.GITHUB_EVENT_NAME || "";
  const isPr = eventName === "pull_request" || eventName === "pull_request_target";
  const baseRef = process.env.GITHUB_BASE_REF || "";
  const prBody = process.env.PR_BODY || "";
  const baseline = JSON.parse(readFileSync(join(repoRoot, ".github/frontend-baseline-056fe8e1.json"), "utf8"));
  const allowlist = JSON.parse(readFileSync(join(repoRoot, ".github/src-hardcode-allowlist.json"), "utf8"));

  const { changedFiles, addedFiles, numstatRows, baseResolved } = isPr
    ? gitDiffData(repoRoot, baseRef)
    : { changedFiles: [], addedFiles: [], numstatRows: [], baseResolved: "N/A" };

  const parsed = isPr ? parseApprovedFiles(prBody) : null;
  const errors = [];
  errors.push(...checkFrontendFreeze({
    repoRoot,
    baseline,
    changedFiles,
    approvedFiles: parsed?.found ? parsed.files : null,
  }));
  if (isPr) {
    errors.push(...checkPrFileList({ changedFiles, prBody }));
    errors.push(...checkFrontendChurn(numstatRows, addedFiles));
  }
  errors.push(...checkSrcHardcodes({ repoRoot, allowlist }));
  errors.push(...checkWranglerToml({ repoRoot }));

  const debtCount = (allowlist.entries || []).filter((e) => e.status === "single_user_debt").length;
  console.log(JSON.stringify({
    gate: "ci-governance-gates",
    eventName: eventName || "local",
    base: baseResolved,
    changedFileCount: changedFiles.length,
    hardcodeAllowlistCount: (allowlist.entries || []).length,
    singleUserDebtCount: debtCount,
    errorCount: errors.length,
  }));

  if (errors.length) {
    for (const err of errors) process.stderr.write(`FAIL ${err}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write("PASS: frontend freeze, PR file list, frontend churn, and src hardcode gates passed\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
