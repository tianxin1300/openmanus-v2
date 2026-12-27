const SHA = /^[0-9a-f]{40}$/i;
const FORBIDDEN = /(^|\/)(?:\.env(?:$|[./])|\.github\/workflows\/[^/]+|secrets?(?:\/|$)|credentials?(?:\/|$)|private(?:\/|$)|certs?(?:\/|$)|keys?(?:\/|$))|\.(?:pem|p12|pfx|key|keystore|jks)$/i;

export function validateMainWrite({ repo, expectedSha, changes, actor }) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ""))) throw new Error("repository_invalid");
  if (!SHA.test(String(expectedSha || ""))) throw new Error("expected_main_sha_invalid");
  if (!actor || typeof actor !== "string" || actor.length > 200) throw new Error("signed_operator_required");
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > 100) throw new Error("changes_invalid");
  const paths = new Set();
  for (const change of changes) {
    const path = String(change?.path || "");
    if (!path || path.length > 500 || path.startsWith("/") || path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("change_path_invalid");
    if (FORBIDDEN.test(path) || path === ".github/workflows" || path.startsWith(".github/workflows/")) throw new Error("protected_path_denied:" + path);
    if (paths.has(path)) throw new Error("duplicate_change_path:" + path);
    paths.add(path);
    if (!["upsert", "delete"].includes(change.operation)) throw new Error("change_operation_invalid:" + path);
    if (change.operation === "upsert" && typeof change.content !== "string") throw new Error("change_content_required:" + path);
  }
  return { repo, expectedSha: expectedSha.toLowerCase(), actor, paths: [...paths].sort() };
}

export function formatAuditCommitMessage({ action, actor, repo, originalSha, originalTree, resultingTree, paths, outcome, recoveryOf }) {
  const record = {
    schema: "openmanus.direct-main-write.audit.v1",
    action, actor, repo, original_sha: originalSha, original_tree: originalTree,
    resulting_tree: resultingTree, paths: [...paths].sort(), outcome,
    ...(recoveryOf ? { recovery_of: recoveryOf } : {})
  };
  return "chore(direct-main-write): " + action + "\n\n" +
    Object.entries(record).map(([key, value]) => key.toUpperCase() + "=" +
      (Array.isArray(value) ? value.join(",") : String(value))).join("\n");
}

export function selectDirectMainWriteSmoke(context, env, liveSmoke) {
  if (context?.smoke_failure_injection !== undefined && typeof context.smoke_failure_injection !== "boolean") throw new Error("direct_main_write_smoke_context_invalid");
  if (context?.smoke_failure_injection !== true) return liveSmoke;
  if (env?.DIRECT_MAIN_WRITE_SMOKE_TEST_ENABLED !== "true") throw new Error("direct_main_write_smoke_test_disabled");
  return async () => ({ ok: false, reason: "authorized_smoke_failure_injection" });
}

export async function writeMainWithRecovery({ github, repo, expectedSha, actor, changes, smoke }) {
  const validated = validateMainWrite({ repo, expectedSha, actor, changes });
  const current = await github.getRef(repo, "heads/main");
  if (current.sha !== validated.expectedSha) throw new Error("main_sha_conflict");
  const original = await github.getCommit(repo, current.sha);
  const originalTree = original.tree.sha;
  if (!SHA.test(originalTree)) throw new Error("rollback_tree_unavailable");
  const rollbackPoint = { sha: current.sha, tree: originalTree };
  const entries = [];
  for (const change of changes) {
    if (change.operation === "delete") entries.push({ path: change.path, mode: "100644", type: "blob", sha: null });
    else {
      const blob = await github.createBlob(repo, change.content);
      if (!SHA.test(String(blob.sha || ""))) throw new Error("blob_creation_failed:" + change.path);
      entries.push({ path: change.path, mode: "100644", type: "blob", sha: blob.sha });
    }
  }
  const tree = await github.createTree(repo, originalTree, entries);
  if (!SHA.test(String(tree.sha || ""))) throw new Error("tree_creation_failed");
  const message = formatAuditCommitMessage({
    action: "write", actor, repo, originalSha: current.sha, originalTree,
    resultingTree: tree.sha, paths: validated.paths, outcome: "committed"
  });
  const commit = await github.createCommit(repo, message, tree.sha, [current.sha]);
  if (!SHA.test(String(commit.sha || ""))) throw new Error("commit_creation_failed");
  await github.updateRef(repo, "heads/main", commit.sha, current.sha);
  let smokeResult;
  try {
    smokeResult = await smoke(commit.sha);
    if (smokeResult !== true && smokeResult?.ok !== true) throw new Error("smoke_failed");
    return { commitSha: commit.sha, rollbackPoint, smoke: smokeResult };
  } catch (error) {
    const latest = await github.getRef(repo, "heads/main");
    if (latest.sha !== commit.sha) throw new Error("recovery_ref_conflict");
    const recoveryMessage = formatAuditCommitMessage({
      action: "recovery", actor, repo, originalSha: current.sha, originalTree,
      resultingTree: originalTree, paths: validated.paths,
      outcome: "restored_after_smoke_failure", recoveryOf: commit.sha
    });
    const recovery = await github.createCommit(repo, recoveryMessage, originalTree, [commit.sha]);
    if (!SHA.test(String(recovery.sha || ""))) throw new Error("recovery_commit_creation_failed");
    await github.updateRef(repo, "heads/main", recovery.sha, commit.sha);
    throw new Error("smoke_failed_recovered:" + recovery.sha + ":" + String(error?.message || error).slice(0, 120));
  }
}
