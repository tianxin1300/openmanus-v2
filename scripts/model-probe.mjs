// Run the full model probe against production and write the results
// file. Keys stay inside the production Worker; this script only holds
// the dispatch token (read from a local file, never printed).
//
// Usage: node scripts/model-probe.mjs [output.md]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const tokenPath = process.env.MCP_DISPATCH_TOKEN_FILE
  || (process.env.HOME + "/workspace/user/credentials/mcp-dispatch-token-secondary.txt");
const token = readFileSync(tokenPath, "utf8").trim();
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const output = process.argv[2] || "docs/model-probe-results.md";

const response = await fetch("https://my-github-mcp.tianxinyuan881.workers.dev/internal/model-probe", {
  method: "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  body: "{}",
  signal: AbortSignal.timeout(600000),
});
const report = await response.json().catch(() => null);
if (!report || !Array.isArray(report.results)) {
  console.error("model probe failed: HTTP " + response.status);
  process.exit(1);
}

const mark = (ok) => (ok ? "PASS" : "FAIL");
const esc = (value) => String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const lines = [
  "# Model probe results",
  "",
  "- Probed at: " + report.probedAt,
  "- Base SHA: " + sha,
  "- Healthy: " + report.healthyCount + "/" + report.total,
  "- Task-eligible: " + (report.taskEligible.join(", ") || "none"),
  "",
  "| Provider | Model | Metadata | Streaming | Tool call | Write intent | Error classified | First token ms | Chunks | Error |",
  "|---|---|---|---|---|---|---|---:|---:|---|",
];
for (const r of report.results) {
  const error = r.error ? [r.error.kind, r.error.status, r.error.code, r.error.upstream].filter(Boolean).join(" ") : "";
  lines.push("| " + [
    r.provider, r.model,
    mark(r.checks.metadata), mark(r.checks.streaming), mark(r.checks.toolCall),
    mark(r.checks.writeIntent), mark(r.checks.errorClassified),
    r.firstTokenMs ?? "-", r.chunks, esc(error),
  ].join(" | ") + " |");
}
lines.push("", "## Tool calls observed", "");
for (const r of report.results) {
  lines.push("- " + r.provider + "/" + r.model + ": " + esc(JSON.stringify(r.toolCalls)));
}
lines.push("");
writeFileSync(output, lines.join("\n"));
console.log("wrote " + output + " healthy=" + report.healthyCount + "/" + report.total);
console.log(JSON.stringify(report, null, 2));
