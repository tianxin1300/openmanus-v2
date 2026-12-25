import test from "node:test";
import assert from "node:assert/strict";
import {
  createBranch,
  createPullRequest,
  getBranch,
  listRepositoryFiles,
  patchFiles,
  readRepositoryFiles,
  waitForChecks,
} from "../../src/tools/github.mjs";

const repo = "tianxin1300/openmanus-v2";
const mainSha = "431c564f3a5105a9ffae73dfd09e08e8e984f1a1";
const treeSha = "7b978d586ec5e686a609eabcb2bd5c939623d863";
const blobSha = "1111111111111111111111111111111111111111";
const createSha = "2222222222222222222222222222222222222222";
const patchSha = "3333333333333333333333333333333333333333";

function mcpResponse(id, payload) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return Response.json({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }] },
  });
}

function makeEnv(handlers) {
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
          if (!(name in handlers)) throw new Error("unexpected_tool:" + name);
          return mcpResponse(rpc.id, handlers[name](args, calls));
        },
      },
    },
  };
}

test("get_branch, get_commit (REST commit.commit.tree.sha), get_tree, and get_file real contracts", async () => {
  const { env, calls } = makeEnv({
    get_branch: (args) => ({
      name: args.branch,
      commit: { sha: mainSha, url: "https://api.github.com/repos/" + repo + "/commits/" + mainSha },
      _links: { self: "https://api.github.com/repos/" + repo + "/branches/" + args.branch },
      protected: false,
      protection: { enabled: false },
      protection_url: "https://api.github.com/repos/" + repo + "/branches/" + args.branch + "/protection",
    }),
    get_commit: () => ({
      sha: mainSha,
      node_id: "C_kwDOexample",
      commit: {
        message: "fix: sample",
        tree: { sha: treeSha, url: "https://api.github.com/repos/" + repo + "/git/trees/" + treeSha },
      },
      url: "https://api.github.com/repos/" + repo + "/commits/" + mainSha,
      html_url: "https://github.com/" + repo + "/commit/" + mainSha,
      parents: [],
      stats: { total: 1, additions: 1, deletions: 0 },
      files: [],
    }),
    get_tree: (args) => {
      assert.equal(args.tree_sha, treeSha);
      assert.equal(args.recursive, true);
      return {
        sha: treeSha,
        url: "https://api.github.com/repos/" + repo + "/git/trees/" + treeSha,
        truncated: false,
        tree: [
          { path: "docs", mode: "040000", type: "tree", sha: blobSha, url: "https://api.github.com/tree" },
          { path: "README.md", mode: "100644", type: "blob", sha: blobSha, size: 12, url: "https://api.github.com/blob" },
        ],
      };
    },
    get_file: () => "hello world\n",
  });

  const branch = await getBranch(env, repo, "main", { authorizedRepos: [repo] });
  assert.equal(branch.commit.sha, mainSha);
  const files = await listRepositoryFiles(env, repo, mainSha, { authorizedRepos: [repo] });
  assert.deepEqual(files, [{ path: "README.md", size: 12 }]);
  const read = await readRepositoryFiles(env, repo, mainSha, ["README.md"], { authorizedRepos: [repo] });
  assert.deepEqual(read, [{ path: "README.md", content: "hello world\n" }]);
  assert.ok(calls.some((c) => c.name === "get_commit"));
  assert.ok(calls.some((c) => c.name === "get_tree"));
  assert.ok(calls.some((c) => c.name === "get_file"));
});

test("get_commit also remains compatible with Git Data commit.tree.sha shape and fails closed when missing", async () => {
  const { env } = makeEnv({
    get_commit: () => ({ sha: mainSha, tree: { sha: treeSha } }),
    get_tree: () => ({ sha: treeSha, truncated: false, tree: [{ path: "a.md", mode: "100644", type: "blob", sha: blobSha, size: 3 }] }),
  });
  assert.deepEqual(await listRepositoryFiles(env, repo, mainSha, { authorizedRepos: [repo] }), [{ path: "a.md", size: 3 }]);

  const missing = makeEnv({
    get_commit: () => ({ sha: mainSha, commit: { message: "no tree" } }),
  });
  await assert.rejects(() => listRepositoryFiles(missing.env, repo, mainSha, { authorizedRepos: [repo] }), /github_commit_tree_missing/);
});

test("create_branch, create_file, and patch_file real my-github-mcp return shapes", async () => {
  let headSha = mainSha;
  let content = "line one\n";
  const branchName = "code/task-contract1234";
  const { env, calls } = makeEnv({
    get_branch: (args) => ({
      name: args.branch,
      commit: { sha: args.branch === "main" ? mainSha : headSha },
      protected: false,
    }),
    create_branch: (args) => ({
      ref: "refs/heads/" + args.branch,
      branch: args.branch,
      head_sha: mainSha,
      id: mainSha,
      url: "https://github.com/" + repo + "/tree/" + args.branch,
    }),
    create_file: (args) => {
      headSha = createSha;
      content = args.content;
      return {
        content: { path: args.path, sha: blobSha, html_url: "https://github.com/" + repo + "/blob/" + args.branch + "/" + args.path },
        commit: { sha: createSha },
        id: createSha,
        url: "https://github.com/" + repo + "/blob/" + args.branch + "/" + args.path,
      };
    },
    get_file: () => content,
    patch_file: (args) => {
      content = content.replace(args.search, args.replace);
      headSha = patchSha;
      return {
        repository: repo,
        branch: args.branch,
        path: args.path,
        commit_sha: patchSha,
        blob_sha: blobSha,
        previous_blob_sha: blobSha,
        parent_sha: createSha,
        searches_applied: 1,
        bytes_before: 9,
        bytes_after: content.length,
        url: "https://github.com/" + repo + "/commit/" + patchSha,
      };
    },
  });

  const created = await createBranch(env, repo, branchName, mainSha, { authorizedRepos: [repo] });
  assert.deepEqual(created, { branch: branchName, headSha: mainSha });

  const createdFile = await patchFiles(env, repo, mainSha, branchName, [
    { action: "create", path: "docs/new.md", content: "line one\n" },
  ], { authorizedRepos: [repo] });
  assert.equal(createdFile.headSha, createSha);
  assert.equal(createdFile.changes[0].status, "added");

  const patched = await patchFiles(env, repo, createSha, branchName, [
    { action: "patch", path: "docs/new.md", search: "line one", replace: "line two" },
  ], { authorizedRepos: [repo] });
  assert.equal(patched.headSha, patchSha);
  assert.equal(patched.changes[0].after, "line two\n");
  assert.ok(calls.some((c) => c.name === "create_branch"));
  assert.ok(calls.some((c) => c.name === "create_file"));
  assert.ok(calls.some((c) => c.name === "patch_file"));
});

test("list_runs, list_run_jobs (accepting skipped optional jobs, rejecting failures/all-skipped), and create_pr real contracts", async () => {
  const runUrl = "https://github.com/" + repo + "/actions/runs/51305643559";
  const passing = makeEnv({
    list_runs: () => ({
      total_count: 1,
      workflow_runs: [{ id: 51305643559, head_sha: patchSha, status: "completed", conclusion: "success", html_url: runUrl }],
    }),
    list_run_jobs: () => ({
      total_count: 4,
      jobs: [
        { id: 1, name: "l1-guardrails", status: "completed", conclusion: "success" },
        { id: 2, name: "ui-screenshots", status: "completed", conclusion: "success" },
        { id: 3, name: "credential-preflight", status: "completed", conclusion: "skipped" },
        { id: 4, name: "deploy", status: "completed", conclusion: "skipped" },
      ],
    }),
    list_prs: () => [],
    create_pr: () => ({
      number: 99,
      html_url: "https://github.com/" + repo + "/pull/99",
      state: "open",
      title: "[V2 Task] sample",
      head: { ref: "code/task-contract1234", sha: patchSha },
      base: { ref: "main", sha: mainSha },
    }),
  });

  const ci = await waitForChecks(passing.env, repo, patchSha, { authorizedRepos: [repo] });
  assert.deepEqual(ci, { runId: 51305643559, runIds: [51305643559], runUrl, artifacts: [] });
  const pr = await createPullRequest(passing.env, repo, "code/task-contract1234", "[V2 Task] sample", "body", "main", { authorizedRepos: [repo] });
  assert.equal(pr.number, 99);
  assert.equal(pr.html_url, "https://github.com/" + repo + "/pull/99");
  const existingPr = makeEnv({
    list_prs: () => [{
      number: 100,
      html_url: "https://github.com/" + repo + "/pull/100",
      state: "open",
      head: { ref: "code/task-contract1234", sha: patchSha },
      base: { ref: "main", sha: mainSha },
    }],
  });
  const reused = await createPullRequest(existingPr.env, repo, "code/task-contract1234", "[V2 Task] sample", "body", "main", { authorizedRepos: [repo] });
  assert.equal(reused.number, 100);
  assert.equal(reused.reused, true);

  const failedJob = makeEnv({
    list_runs: () => ({ total_count: 1, workflow_runs: [{ id: 10, head_sha: patchSha, status: "completed", conclusion: "success", html_url: runUrl }] }),
    list_run_jobs: () => ({ total_count: 2, jobs: [{ id: 1, status: "completed", conclusion: "success" }, { id: 2, status: "completed", conclusion: "failure" }] }),
  });
  await assert.rejects(() => waitForChecks(failedJob.env, repo, patchSha, { authorizedRepos: [repo] }), /ci_jobs_not_all_success/);

  const allSkipped = makeEnv({
    list_runs: () => ({ total_count: 1, workflow_runs: [{ id: 11, head_sha: patchSha, status: "completed", conclusion: "success", html_url: runUrl }] }),
    list_run_jobs: () => ({ total_count: 1, jobs: [{ id: 1, status: "completed", conclusion: "skipped" }] }),
  });
  await assert.rejects(() => waitForChecks(allSkipped.env, repo, patchSha, { authorizedRepos: [repo] }), /ci_jobs_not_all_success/);
});
