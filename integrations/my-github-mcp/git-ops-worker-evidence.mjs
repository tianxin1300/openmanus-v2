const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function verifyGitOpsArtifactWithRetry({
  readEvidence,
  validate,
  attempts = 6,
  delayMs = 1000,
  sleepImpl = sleep
}) {
  if (typeof readEvidence !== "function" || typeof validate !== "function" ||
      !Number.isInteger(attempts) || attempts < 1 ||
      !Number.isFinite(delayMs) || delayMs < 0 ||
      typeof sleepImpl !== "function") {
    throw new TypeError("git_ops_evidence_retry_configuration_invalid");
  }

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const evidence = await readEvidence();
      if (validate(evidence)) return true;
    } catch {
      // A transient read failure consumes one attempt; exhaustion fails closed.
    }
    if (attempt + 1 < attempts) await sleepImpl(delayMs);
  }
  return false;
}
