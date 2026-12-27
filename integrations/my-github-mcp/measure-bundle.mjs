import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), "my-github-mcp-bundle-"));
const baselineRoot = join(temporary, "baseline");
const baselineOut = join(temporary, "baseline-out");
const currentOut = join(temporary, "current-out");

async function filesUnder(directory) {
  const files = [];
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && !entry.name.endsWith(".map")) files.push(path);
    }
  }
  await walk(directory);
  return files.sort();
}

async function measure(directory, outdir) {
  const run = spawnSync("npx", [
    "--yes", "wrangler@4", "deploy", "--dry-run", "--outdir", outdir,
    "--config", join(directory, "wrangler.toml")
  ], { cwd: here, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (run.status !== 0) {
    process.stderr.write(run.stdout || "");
    process.stderr.write(run.stderr || "");
    throw new Error("wrangler_dry_run_failed");
  }
  const paths = await filesUnder(outdir);
  const buffers = await Promise.all(paths.map(path => readFile(path)));
  const combined = Buffer.concat(buffers);
  return { bytes: combined.length, gzip_bytes: gzipSync(combined, { level: 9 }).length, files: paths.length };
}

try {
  await mkdir(baselineRoot, { recursive: true });
  await copyFile(join(here, "worker.js"), join(baselineRoot, "worker.js"));
  await copyFile(join(here, "operational-tools.js"), join(baselineRoot, "operational-tools.js"));
  await copyFile(join(here, "git-ops-evidence.mjs"), join(baselineRoot, "git-ops-evidence.mjs"));
  await copyFile(join(here, "git-ops-worker-evidence.mjs"), join(baselineRoot, "git-ops-worker-evidence.mjs"));
  await copyFile(join(here, "blob-upload-session.mjs"), join(baselineRoot, "blob-upload-session.mjs"));
  await copyFile(join(here, "wrangler.toml"), join(baselineRoot, "wrangler.toml"));
  await writeFile(join(baselineRoot, "sealed-box.js"),
    'export async function sealSecret() { throw new Error("baseline_sealed_box_stub"); }\n');
  // Keep the baseline worker importable without including the new feature in its baseline bundle.
  await writeFile(join(baselineRoot, "direct-main-write.mjs"),
    'export async function writeMainWithRecovery() { throw new Error("baseline_direct_main_write_stub"); }\nexport function selectDirectMainWriteSmoke() { return async () => ({ ok: true }); }\n');
  await writeFile(join(baselineRoot, "direct-main-write-approval.mjs"),
    'export async function authorizeDirectMainWrite() { throw new Error("baseline_direct_main_write_approval_stub"); }\\n');
  const baseline = await measure(baselineRoot, baselineOut);
  const current = await measure(here, currentOut);
  const report = {
    baseline,
    current,
    delta_bytes: current.bytes - baseline.bytes,
    delta_gzip_bytes: current.gzip_bytes - baseline.gzip_bytes,
    measurement: "Wrangler deploy --dry-run output; same Worker source with sealed-box dependency stubbed vs real pinned dependency"
  };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} finally {
  await rm(temporary, { recursive: true, force: true });
}
