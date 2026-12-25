import test from "node:test";
import assert from "node:assert/strict";
import { checkRunsOnce } from "../../src/tools/github.mjs";

const REPO = "org-a/repo-a";
const SHA = "a".repeat(40);

function makeEnv(runs, jobsByRun) {
  const calls = [];
  return {
    calls,
    env: {
      MCP_DISPATCH_TOKEN: "test-token",
      MY_GITHUB_MCP: {
        async fetch(request) {
          const rpc = await request.json();
          const { name, arguments: args } = rpc.params;
          calls.push({ name, args });
          const value = name === "list_runs"
            ? (Array.isArray(runs) ? { workflow_runs: runs, total_count: runs.length } : runs)
            : name === "list_run_jobs"
              ? (Array.isArray(jobsByRun[args.run_id]) ? { jobs: jobsByRun[args.run_id] } : jobsByRun[args.run_id] || { jobs: [] })
              : null;
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
        },
      },
    },
  };
}

const successfulJob = (name = "l1-guardrails") => ({ name, status: "completed", conclusion: "success" });

test("CI aggregation rejects an older green run when the latest run for that workflow failed", async () => {
  const runs = [
    { id: 101, workflow_id: 1, run_number: 1, head_sha: SHA, status: "completed", conclusion: "success", html_url: "https://example.test/101" },
    { id: 102, workflow_id: 1, run_number: 2, head_sha: SHA, status: "completed", conclusion: "failure", html_url: "https://example.test/102" },
    { id: 201, workflow_id: 2, run_number: 1, head_sha: SHA, status: "completed", conclusion: "success", html_url: "https://example.test/201" },
  ];
  const { env, calls } = makeEnv(runs, { 101: [successfulJob()], 102: [successfulJob()], 201: [successfulJob("ui-screenshots")] });
  const result = await checkRunsOnce(env, REPO, SHA, { authorizedRepos: [REPO] });
  assert.equal(result.done, true);
  assert.equal(result.ok, false);
  assert.match(result.error, /ci_failed/);
  assert.equal(calls.some((call) => call.name === "list_run_jobs"), false);
});

test("CI aggregation checks every latest workflow run and every applicable job", async () => {
  const runs = [
    { id: 101, workflow_id: 1, run_number: 1, head_sha: SHA, status: "completed", conclusion: "failure", html_url: "https://example.test/101" },
    { id: 102, workflow_id: 1, run_number: 2, head_sha: SHA, status: "completed", conclusion: "success", html_url: "https://example.test/102" },
    { id: 201, workflow_id: 2, run_number: 1, head_sha: SHA, status: "completed", conclusion: "success", html_url: "https://example.test/201" },
  ];
  const { env, calls } = makeEnv(runs, { 102: [successfulJob()], 201: [successfulJob("ui-screenshots")] });
  const result = await checkRunsOnce(env, REPO, SHA, { authorizedRepos: [REPO] });
  assert.equal(result.done, true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.runIds.sort(), [102, 201]);
  assert.deepEqual(calls.filter((call) => call.name === "list_run_jobs").map((call) => call.args.run_id).sort(), [102, 201]);
});

test("CI aggregation stays pending while any latest workflow run is still running", async () => {
  const runs = [
    { id: 101, workflow_id: 1, run_number: 1, head_sha: SHA, status: "completed", conclusion: "success" },
    { id: 102, workflow_id: 2, run_number: 1, head_sha: SHA, status: "in_progress", conclusion: null },
  ];
  const { env, calls } = makeEnv(runs, {});
  const result = await checkRunsOnce(env, REPO, SHA, { authorizedRepos: [REPO] });
  assert.equal(result.done, false);
  assert.equal(result.status, "in_progress");
  assert.equal(calls.some((call) => call.name === "list_run_jobs"), false);
});

test("CI aggregation excludes the push-only Workspace Runner execution workflow from PR CI evidence", async () => {
  const runs = [
    { id: 501, workflow_id: 50, path: ".github/workflows/workspace-runner.yml", event: "push", head_sha: SHA, status: "completed", conclusion: "failure" },
    { id: 502, workflow_id: 51, path: ".github/workflows/ci.yml", event: "pull_request", head_sha: SHA, status: "completed", conclusion: "success" },
  ];
  const { env, calls } = makeEnv(runs, { 502: [successfulJob()] });
  const result = await checkRunsOnce(env, REPO, SHA, { authorizedRepos: [REPO] });
  assert.equal(result.done, true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.runIds, [502]);
  assert.deepEqual(calls.filter((call) => call.name === "list_run_jobs").map((call) => call.args.run_id), [502]);
});

test("CI aggregation fails closed on truncated run listings and all-skipped workflows", async () => {
  const run = { id: 401, workflow_id: 4, run_number: 1, head_sha: SHA, status: "completed", conclusion: "success" };
  const truncated = makeEnv({ total_count: 2, workflow_runs: [run] }, {});
  const missingRun = await checkRunsOnce(truncated.env, REPO, SHA, { authorizedRepos: [REPO] });
  assert.equal(missingRun.done, false);
  assert.equal(missingRun.status, "incomplete_run_listing");
  const allSkipped = makeEnv([run], { 401: [{ name: "deploy", status: "completed", conclusion: "skipped" }] });
  const skippedResult = await checkRunsOnce(allSkipped.env, REPO, SHA, { authorizedRepos: [REPO] });
  assert.equal(skippedResult.done, true);
  assert.equal(skippedResult.ok, false);
  assert.match(skippedResult.error, /no_required_successful_jobs/);
  const truncatedJobs = makeEnv([run], { 401: { total_count: 2, jobs: [successfulJob()] } });
  const jobsResult = await checkRunsOnce(truncatedJobs.env, REPO, SHA, { authorizedRepos: [REPO] });
  assert.equal(jobsResult.done, true);
  assert.equal(jobsResult.ok, false);
  assert.match(jobsResult.error, /job_listing_incomplete/);
});

test("CI aggregation does not treat a skipped applicable job as passing", async () => {
  const runs = [{ id: 301, workflow_id: 3, run_number: 1, head_sha: SHA, status: "completed", conclusion: "success" }];
  const { env } = makeEnv(runs, { 301: [successfulJob(), { name: "required-integration", status: "completed", conclusion: "skipped" }] });
  const result = await checkRunsOnce(env, REPO, SHA, { authorizedRepos: [REPO] });
  assert.equal(result.done, true);
  assert.equal(result.ok, false);
  assert.match(result.error, /required-integration/);
});
