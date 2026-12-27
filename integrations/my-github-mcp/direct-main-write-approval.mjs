const encoder = new TextEncoder();
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,80}$/;

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || !left || !right) return false;
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    diff |= (left.charCodeAt(index % left.length) || 0) ^ (right.charCodeAt(index % right.length) || 0);
  }
  return diff === 0;
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function grantsFromSecret(raw) {
  if (typeof raw !== "string" || !raw) throw new Error("direct_main_write_approval_not_configured");
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error("direct_main_write_approval_config_invalid"); }
  if (!Array.isArray(parsed?.grants) || parsed.grants.length < 1 || parsed.grants.length > 50) {
    throw new Error("direct_main_write_approval_config_invalid");
  }
  for (const grant of parsed.grants) {
    if (!grant || typeof grant.id !== "string" || !ID.test(grant.id) ||
        typeof grant.repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(grant.repo) ||
        grant.operation !== "direct_main_write" || !Number.isSafeInteger(grant.expires_at) ||
        !HASH.test(String(grant.credential_sha256 || ""))) {
      throw new Error("direct_main_write_approval_config_invalid");
    }
  }
  return parsed.grants;
}

export async function authorizeDirectMainWrite({ repo, credential, env, now = Date.now() }) {
  if (typeof credential !== "string" || credential.length < 32 || credential.length > 256) {
    throw new Error("direct_main_write_approval_credential_required");
  }
  if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("repository_invalid");
  }
  const suppliedHash = await sha256(credential);
  const grants = grantsFromSecret(env?.DIRECT_MAIN_WRITE_APPROVALS);
  const grant = grants.find(candidate =>
    candidate.repo === repo &&
    candidate.operation === "direct_main_write" &&
    candidate.expires_at > Math.floor(now / 1000) &&
    constantTimeEqual(candidate.credential_sha256, suppliedHash)
  );
  if (!grant) throw new Error("direct_main_write_approval_denied");
  return { grantId: grant.id, repo: grant.repo, operation: grant.operation, expiresAt: grant.expires_at };
}
