import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createBranch,
  createPullRequest,
  listPullRequestFiles,
  mergePullRequest,
  getBranch,
  listRepositoryFiles,
  patchFiles,
  readRepositoryFiles,
  waitForChecks,
} from "../../src/tools/github.mjs";

const repo = "tianxin1300/openmanus-v2";
const baseSha = "a".repeat(40);
const nextSha = "b".repeat(40);

function mockEnv() {
  let branchSha = null;
  let file = "before\n";
  const prs = [];
  const calls = [];
  const env = {
    MCP_DISPATCH_TOKEN: "test-service-token",
    MY_GITHUB_MCP: {
      async fetch(request) {
        assert.equal(request.headers.get("authorization"), "Bearer test-service-token");
        const rpc = await request.json();
        assert.equal(rpc.method, "tools/call");
        const { name, arguments: args } = rpc.params;
        calls.push({ name, args });
        let result;
        if (name === "get_branch") {
          const sha = args.branch === "main" ? baseSha : branchSha;
          result = { name: args.branch, commit: { sha } };
        } else if (name === "create_branch") {
          branchSha = baseSha;
          result = { created: true };
        } else if (name === "get_file") {
          result = file;
        } else if (name === "patch_file") {
          assert.equal(file.split(args.search).length - 1, 1);
          file = file.replace(args.search, args.replace);
          branchSha = nextSha;
          result = { head_sha: nextSha };
        } else if (name === "create_file") {
          file = args.content;
          branchSha = nextSha;
          result = { head_sha: nextSha };
        } else if (name === "get_commit") {
          result = { tree: { sha: "c".repeat(40) } };
        } else if (name === "get_tree") {
          result = { truncated: false, tree: [{ type: "blob", path: "README.md", size: file.length, sha: "d".repeat(40) }] };
        } else if (name === "list_runs") {
          result = { workflow_runs: [{ id: 42, head_sha: nextSha, status: "completed", conclusion: "success", html_url: "https://github.com/example/run/42" }] };
        } else if (name === "list_run_jobs") {
          result = { jobs: [{ id: 43, status: "completed", conclusion: "success" }] };
        } else if (name === "list_prs") {
          const headBranch = String(args.head || "").split(":").pop();
          result = prs.filter((p) => p.head?.ref === headBranch && (!args.base || p.base?.ref === args.base));
        } else if (name === "list_pr_files") {
          result = [{ filename: "README.md", status: "modified" }];
        } else if (name === "merge_pr") {
          result = { merged: true, sha: "f".repeat(40), message: "Pull Request successfully merged" };
        } else if (name === "create_pr") {
          const created = {
            number: 55 + prs.length,
            html_url: "https://github.com/tianxin1300/openmanus-v2/pull/" + (55 + prs.length),
            state: "open",
            head: { ref: args.head, sha: branchSha || nextSha },
            base: { ref: args.base || "main", sha: baseSha },
          };
          prs.push(created);
          result = created;
        } else {
          throw new Error("unexpected_tool:" + name);
        }
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] },
        });
      },
    },
  };
  return { env, calls, prs, getFile: () => file };
}

test("GitHub operations use the my-github-mcp Service Binding, not a direct GitHub token", async () => {
  const source = await readFile(new URL("../../src/tools/github.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /api\.github\.com|GITHUB_TOKEN/);
  const { env, calls } = mockEnv();
  const main = await getBranch(env, repo, "main", { authorizedRepos: [repo] });
  assert.equal(main.commit.sha, baseSha);
  await createBranch(env, repo, "code/task-1234567890ab", baseSha, { authorizedRepos: [repo] });
  const result = await patchFiles(env, repo, baseSha, "code/task-1234567890ab", [
    { action: "patch", path: "README.md", search: "before", replace: "after" },
  ], { authorizedRepos: [repo] });
  assert.equal(result.headSha, nextSha);
  assert.equal(result.changes[0].after, "after\n");
  assert.equal(calls.some((call) => call.name === "create_branch"), true);
  assert.equal(calls.some((call) => call.name === "patch_file"), true);
});

test("repository discovery, bounded reads, CI evidence, and idempotent PR creation use MCP tools", async () => {
  const { env, calls, prs } = mockEnv();
  const files = await listRepositoryFiles(env, repo, baseSha, { authorizedRepos: [repo] });
  assert.deepEqual(files, [{ path: "README.md", size: 7 }]);
  const read = await readRepositoryFiles(env, repo, baseSha, ["README.md"], { authorizedRepos: [repo] });
  assert.equal(read[0].content, "before\n");
  const ci = await waitForChecks(env, repo, nextSha, { authorizedRepos: [repo] });
  assert.equal(ci.runId, 42);
  assert.equal(ci.runUrl, "https://github.com/example/run/42");
  const pr = await createPullRequest(env, repo, "code/task-1234567890ab", "Test task", "body", "main", { authorizedRepos: [repo] });
  assert.equal(pr.number, 55);
  const reused = await createPullRequest(env, repo, "code/task-1234567890ab", "Test task", "body", "main", { authorizedRepos: [repo] });
  assert.equal(reused.number, 55);
  assert.equal(reused.reused, true);
  assert.equal(prs.length, 1);
  assert.equal(calls.filter((call) => call.name === "create_pr").length, 1);
  assert.equal(calls.some((call) => call.name === "list_prs"), true);
  const prFiles = await listPullRequestFiles(env, repo, 55, { authorizedRepos: [repo] });
  assert.deepEqual(prFiles, ["README.md"]);
  const merged = await mergePullRequest(env, repo, 55, { sha: nextSha }, { authorizedRepos: [repo] });
  assert.equal(merged.merged, true);
  assert.equal(merged.sha, "f".repeat(40));
});

test("GitHub MCP operations fail closed when the binding or service token is absent", async () => {
  await assert.rejects(getBranch({}, repo, "main", { authorizedRepos: [repo] }), /github_mcp_service_binding_missing/);
  await assert.rejects(getBranch({ MY_GITHUB_MCP: { fetch: async () => new Response("{}") } }, repo, "main", { authorizedRepos: [repo] }), /github_mcp_service_token_missing/);
});
