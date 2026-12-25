import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { executeGitOps } from "../git-ops-runner.mjs";

const REPO = "tianxin1300/openmanus-v2";
const SOURCE = "feature/git-ops-check";
const REQUEST = "mcp-" + "a".repeat(48);

function command(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function configure(cwd) {
  command(cwd, ["config", "user.name", "Git Ops Test"]);
  command(cwd, ["config", "user.email", "git-ops-test@example.invalid"]);
}

function fixture({ conflict = false, sequentialConflict = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "git-ops-test-"));
  const remote = join(root, "origin.git");
  const seed = join(root, "seed");
  const runner = join(root, "runner");
  mkdirSync(seed);
  command(root, ["init", "--bare", remote]);
  command(seed, ["init", "-b", "main"]);
  configure(seed);
  writeFileSync(join(seed, conflict || sequentialConflict ? "shared.txt" : "base.txt"), "base\n");
  if (sequentialConflict) writeFileSync(join(seed, "shared2.txt"), "base\n");
  command(seed, ["add", "."]);
  command(seed, ["commit", "-m", "initial"]);
  command(seed, ["remote", "add", "origin", remote]);
  command(seed, ["push", "-u", "origin", "main"]);
  command(seed, ["checkout", "-b", SOURCE]);
  if (conflict) {
    writeFileSync(join(seed, "shared.txt"), "source change\n");
    command(seed, ["add", "."]);
    command(seed, ["commit", "-m", "source change"]);
  } else if (sequentialConflict) {
    writeFileSync(join(seed, "shared.txt"), "source one\n");
    command(seed, ["add", "."]);
    command(seed, ["commit", "-m", "source one"]);
    writeFileSync(join(seed, "shared2.txt"), "source two\n");
    command(seed, ["add", "."]);
    command(seed, ["commit", "-m", "source two"]);
  } else {
    writeFileSync(join(seed, "source.txt"), "source branch\n");
    command(seed, ["add", "."]);
    command(seed, ["commit", "-m", "source change"]);
  }
  command(seed, ["push", "-u", "origin", SOURCE]);
  const sourceHead = command(seed, ["rev-parse", "HEAD"]);
  command(seed, ["checkout", "main"]);
  if (conflict) writeFileSync(join(seed, "shared.txt"), "target change\n");
  else if (sequentialConflict) {
    writeFileSync(join(seed, "shared.txt"), "target one\n");
    writeFileSync(join(seed, "shared2.txt"), "target two\n");
  } else writeFileSync(join(seed, "target.txt"), "target branch\n");
  command(seed, ["add", "."]);
  command(seed, ["commit", "-m", "target change"]);
  command(seed, ["push", "origin", "main"]);
  const targetHead = command(seed, ["rev-parse", "HEAD"]);
  command(root, ["clone", remote, runner]);
  command(runner, ["checkout", "-b", SOURCE, "origin/" + SOURCE]);
  configure(runner);
  const fetchImpl = async (url) => {
    assert.equal(String(url), "https://api.github.com/repos/" + REPO + "/pulls/17");
    const head = command(root, ["--git-dir=" + remote, "rev-parse", "refs/heads/" + SOURCE]);
    return Response.json({
      state: "open", merged_at: null,
      head: { ref: SOURCE, sha: head, repo: { full_name: REPO } },
      base: { ref: "main", repo: { full_name: REPO } }
    });
  };
  return { root, remote, seed, runner, sourceHead, targetHead, fetchImpl };
}

function input(sourceHead, operation = "rebase", resolutions = []) {
  return {
    repo: REPO, source_branch: SOURCE, target_branch: "main", pr_number: 17,
    operation, expected_head_sha: sourceHead, resolutions, request_id: REQUEST
  };
}

test("git_ops rebases a behind open-PR branch and pushes the verified new Head", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = await executeGitOps({ input: input(f.sourceHead), cwd: f.runner, token: "test-token", runId: "901", fetchImpl: f.fetchImpl });
  assert.equal(result.status, "success");
  assert.equal(result.run_id, "901");
  assert.equal(result.old_head, f.sourceHead);
  assert.notEqual(result.new_head, f.sourceHead);
  assert.equal(result.target_head, f.targetHead);
  assert.equal(result.push_result, "pushed_and_verified");
  assert.deepEqual(result.conflict_files, []);
  const remoteHead = command(f.root, ["--git-dir=" + f.remote, "rev-parse", "refs/heads/" + SOURCE]);
  assert.equal(remoteHead, result.new_head);
  command(f.root, ["--git-dir=" + f.remote, "merge-base", "--is-ancestor", f.targetHead, remoteHead]);
});

test("git_ops merges the target into the PR head and pushes with the old-head lease", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = await executeGitOps({ input: input(f.sourceHead, "merge"), cwd: f.runner, token: "test-token", runId: "904", fetchImpl: f.fetchImpl });
  assert.equal(result.status, "success");
  assert.equal(result.operation_result, "merged");
  assert.equal(result.push_result, "pushed_and_verified");
  const remoteHead = command(f.root, ["--git-dir=" + f.remote, "rev-parse", "refs/heads/" + SOURCE]);
  assert.equal(remoteHead, result.new_head);
  command(f.root, ["--git-dir=" + f.remote, "merge-base", "--is-ancestor", f.targetHead, remoteHead]);
  command(f.root, ["--git-dir=" + f.remote, "merge-base", "--is-ancestor", f.sourceHead, remoteHead]);
});

test("git_ops merge refuses to overwrite a concurrent source update with a stale lease", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  let calls = 0;
  const racingFetch = async (...args) => {
    const response = await f.fetchImpl(...args);
    calls += 1;
    if (calls === 2) {
      command(f.seed, ["checkout", SOURCE]);
      writeFileSync(join(f.seed, "concurrent.txt"), "concurrent source update\n");
      command(f.seed, ["add", "."]);
      command(f.seed, ["commit", "-m", "concurrent source update"]);
      command(f.seed, ["push", "origin", SOURCE]);
    }
    return response;
  };
  await assert.rejects(() => executeGitOps({ input: input(f.sourceHead, "merge"), cwd: f.runner, token: "test-token", runId: "906", fetchImpl: racingFetch }), /source_branch_push_failed/);
  const remoteHead = command(f.root, ["--git-dir=" + f.remote, "rev-parse", "refs/heads/" + SOURCE]);
  assert.notEqual(remoteHead, f.sourceHead);
  assert.equal(command(f.root, ["--git-dir=" + f.remote, "show", "refs/heads/" + SOURCE + ":concurrent.txt"]), "concurrent source update");
});
test("git_ops aborts a conflicted rebase, reports exact paths, and does not push", async (t) => {
  const f = fixture({ conflict: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = await executeGitOps({ input: input(f.sourceHead), cwd: f.runner, token: "test-token", runId: "902", fetchImpl: f.fetchImpl });
  assert.equal(result.status, "conflict_aborted");
  assert.deepEqual(result.conflict_files, ["shared.txt"]);
  assert.equal(result.new_head, f.sourceHead);
  assert.equal(result.push_result, "not_attempted");
  assert.equal(command(f.runner, ["rev-parse", "HEAD"]), f.sourceHead);
  assert.equal(command(f.root, ["--git-dir=" + f.remote, "rev-parse", "refs/heads/" + SOURCE]), f.sourceHead);
  assert.equal(command(f.runner, ["status", "--porcelain"]), "");
});

test("git_ops continue requires explicit per-file resolution before rebase and push", async (t) => {
  const f = fixture({ conflict: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = await executeGitOps({
    input: input(f.sourceHead, "continue", [{ path: "shared.txt", strategy: "theirs" }]),
    cwd: f.runner, token: "test-token", runId: "903", fetchImpl: f.fetchImpl
  });
  assert.equal(result.status, "success");
  assert.equal(result.operation_result, "rebased_with_explicit_resolutions");
  assert.equal(result.push_result, "pushed_and_verified");
  assert.equal(command(f.runner, ["show", "HEAD:shared.txt"]), "source change");
});

test("git_ops applies explicit choices across sequential rebase conflicts", async (t) => {
  const f = fixture({ sequentialConflict: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = await executeGitOps({
    input: input(f.sourceHead, "continue", [
      { path: "shared.txt", strategy: "theirs" },
      { path: "shared2.txt", strategy: "theirs" }
    ]),
    cwd: f.runner, token: "test-token", runId: "905", fetchImpl: f.fetchImpl
  });
  assert.equal(result.status, "success");
  assert.deepEqual(result.resolved_paths, ["shared.txt", "shared2.txt"]);
  assert.equal(command(f.runner, ["show", "HEAD:shared.txt"]), "source one");
  assert.equal(command(f.runner, ["show", "HEAD:shared2.txt"]), "source two");
});

test("git_ops rejects main as a source branch before any GitHub or Git side effect", async () => {
  let fetchCalls = 0;
  await assert.rejects(() => executeGitOps({
    input: { ...input("a".repeat(40)), source_branch: "main" },
    cwd: tmpdir(), token: "test-token",
    fetchImpl: async () => { fetchCalls++; return Response.json({}); }
  }), /main_source_branch_forbidden/);
  assert.equal(fetchCalls, 0);
});

// Regression for PR #105 acceptance (run 51848504617): the rebase pushed
// successfully (ls-remote already returned the new head), but the single
// immediate GET /pulls/{n} read-back still returned the pre-push head
// because GitHub's PR REST view is eventually consistent after a
// force-push. The runner must poll the post-push PR head with a bounded
// budget instead of failing the whole operation on the first stale read.
test("git_ops retries the post-push PR head read-back until the REST view catches up", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  let postPushReads = 0;
  const laggingFetch = async (...args) => {
    const response = await f.fetchImpl(...args);
    // executeGitOps calls verifyPullRequest twice before the push; the
    // third call is the post-push read-back. Simulate REST lag there:
    // return the pre-push head for the first two post-push reads.
    postPushReads += 1;
    if (postPushReads <= 4) {
      const stale = await response.clone().json();
      stale.head = { ...stale.head, sha: f.sourceHead };
      return Response.json(stale);
    }
    return response;
  };
  const result = await executeGitOps({ input: input(f.sourceHead), cwd: f.runner, token: "test-token", runId: "907", fetchImpl: laggingFetch, postPushVerify: { delayMs: 10 } });
  assert.equal(result.status, "success");
  assert.equal(result.push_result, "pushed_and_verified");
  // 2 pre-push verifies + 3 post-push reads (2 stale + 1 caught up).
  assert.equal(postPushReads, 5);
  const remoteHead = command(f.root, ["--git-dir=" + f.remote, "rev-parse", "refs/heads/" + SOURCE]);
  assert.equal(remoteHead, result.new_head);
});

test("git_ops still fails closed when the post-push PR head never catches up", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  let calls = 0;
  const alwaysStaleFetch = async (...args) => {
    const response = await f.fetchImpl(...args);
    calls += 1;
    if (calls > 2) {
      const stale = await response.clone().json();
      stale.head = { ...stale.head, sha: f.sourceHead };
      return Response.json(stale);
    }
    return response;
  };
  await assert.rejects(
    () => executeGitOps({ input: input(f.sourceHead), cwd: f.runner, token: "test-token", runId: "908", fetchImpl: alwaysStaleFetch, postPushVerify: { delayMs: 10 } }),
    /post_push_pr_head_verification_failed/
  );
  // The push itself succeeded (remote ref moved); only the PR REST view
  // lagged beyond the bounded retry budget, so the run fails closed
  // without claiming pushed_and_verified.
  const remoteHead = command(f.root, ["--git-dir=" + f.remote, "rev-parse", "refs/heads/" + SOURCE]);
  assert.notEqual(remoteHead, f.sourceHead);
});
