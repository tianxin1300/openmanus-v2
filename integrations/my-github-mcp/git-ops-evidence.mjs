const SHA_RE = /^[0-9a-f]{40}$/;

export function validateGitOpsArtifact({ artifact, requestId, repo, inputs, targetRunId, remoteHead, prHead, prState, prHeadRef, prBaseRef }) {
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) return false;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return false;
  if (!Number.isSafeInteger(Number(targetRunId)) || Number(targetRunId) < 1) return false;
  if (artifact.request_id !== requestId || artifact.repository !== repo ||
      artifact.operation !== inputs.operation || artifact.source_branch !== inputs.source_branch ||
      artifact.target_branch !== inputs.target_branch ||
      String(artifact.pr_number) !== String(inputs.pr_number) ||
      artifact.old_head !== inputs.expected_head_sha ||
      !SHA_RE.test(String(artifact.target_head || "")) ||
      String(artifact.run_id) !== String(targetRunId) ||
      prState !== "open" || prHeadRef !== inputs.source_branch || prBaseRef !== inputs.target_branch) return false;
  const expectedRemoteHead = artifact.status === "success" ? artifact.new_head : inputs.expected_head_sha;
  if (!SHA_RE.test(String(expectedRemoteHead || "")) || remoteHead !== expectedRemoteHead || prHead !== expectedRemoteHead) return false;
  if (artifact.status === "success") {
    return SHA_RE.test(String(artifact.new_head || "")) &&
      artifact.push_result === "pushed_and_verified" &&
      Array.isArray(artifact.conflict_files) && artifact.conflict_files.length === 0 &&
      Array.isArray(artifact.resolved_paths) &&
      (inputs.operation === "continue" || artifact.resolved_paths.length === 0);
  }
  if (artifact.status === "conflict_aborted") {
    return artifact.new_head === inputs.expected_head_sha &&
      artifact.push_result === "not_attempted" &&
      Array.isArray(artifact.conflict_files) && artifact.conflict_files.length > 0 &&
      Array.isArray(artifact.resolved_paths) &&
      ["rebase", "continue", "merge"].includes(inputs.operation);
  }
  return false;
}
