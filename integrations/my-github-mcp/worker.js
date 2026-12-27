// source_sha alignment: probe summary dedupe
// source_sha alignment: probe ranking batch
import { sealSecret } from "./sealed-box.js";
import { validateGitOpsArtifact } from "./git-ops-evidence.mjs";
import { verifyGitOpsArtifactWithRetry } from "./git-ops-worker-evidence.mjs";
import { OPERATIONAL_TOOL_NAMES, OPERATIONAL_TOOLS, handleOperationalTool } from "./operational-tools.js";
import { BlobUploadSession, MAX_BLOB_BYTES } from "./blob-upload-session.mjs";
import { writeMainWithRecovery, selectDirectMainWriteSmoke } from "./direct-main-write.mjs";
import { authorizeDirectMainWrite } from "./direct-main-write-approval.mjs";

const BLOB_UPLOAD_TOOL_NAMES = new Set(["blob_upload_start", "blob_upload_append", "blob_upload_finalize"]);
function blobUploadOwner(context, repo) {
  if (!context || context.direct_bearer === true || typeof context.user !== "string" || !context.user || typeof context.installation_id !== "string" || !context.installation_id || typeof context.task_id !== "string" || !context.task_id) throw new Error("signed_upload_context_required");
  if (context.repo !== repo) throw new Error("upload_repository_context_mismatch");
  // Bind the session to the signed user + installation + task + repository;
  // JSON encoding keeps the fields unambiguous even if a value contains ":".
  return JSON.stringify([context.user, context.installation_id, context.task_id, repo]);
}
function blobUploadNamespace(env) {
  if (!env?.BLOB_UPLOADS || typeof env.BLOB_UPLOADS.idFromName !== "function" || typeof env.BLOB_UPLOADS.get !== "function") throw new Error("blob_upload_namespace_unavailable");
  return env.BLOB_UPLOADS;
}
async function blobUploadSessionCall(env, uploadId, payload) {
  if (!/^blob-upload-[0-9a-f-]{36}$/.test(String(uploadId || ""))) throw new Error("upload_id_invalid");
  const namespace = blobUploadNamespace(env);
  const response = await namespace.get(namespace.idFromName(uploadId)).fetch("https://blob-upload.internal/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const data = await response.json();
  if (!data?.ok) throw new Error(String(payload?.action || "blob_upload") + "_failed:" + String(data?.error || "blob_upload_failed").slice(0, 160));
  return data;
}

const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RELAY = "controlled-workflow-dispatch-relay.yml";
const API = "https://api.github.com";
function configuredDefaultRepo(env) {
  const raw = String(env?.MCP_DEFAULT_REPO || "").trim();
  if (REPO_FULL_NAME_RE.test(raw)) return raw;
  try { return [...allowedRepositories(env)].find(value => !value.endsWith("/*")) || ""; } catch { return ""; }
}
function allowedRepositories(env, context = null) {
  if (Array.isArray(context?.allowedRepos) && context.allowedRepos.length > 0) {
    const scoped = context.allowedRepos.filter(value => typeof value === "string" && REPO_FULL_NAME_RE.test(value));
    if (scoped.length > 0) return new Set(scoped);
  }
  const raw = env?.MCP_ALLOWED_REPOSITORIES;
  if (typeof raw !== "string" || !raw.trim()) throw new Error("repository_allowlist_configuration_invalid");
  let values;
  try { values = JSON.parse(raw); } catch { throw new Error("repository_allowlist_configuration_invalid"); }
  const validScope = value => typeof value === "string" &&
    /^[A-Za-z0-9_.-]+\/(?:\*|[A-Za-z0-9_.-]+)$/.test(value);
  if (!Array.isArray(values) || values.length < 1 ||
      values.some(value => !validScope(value)) ||
      new Set(values).size !== values.length) {
    throw new Error("repository_allowlist_configuration_invalid");
  }
  return new Set(values);
}
function repoAllowed(env, repo, context = null) {
  if (typeof repo !== "string" || !REPO_FULL_NAME_RE.test(repo)) return false;
  try {
    const scopes = allowedRepositories(env, context);
    const owner = repo.slice(0, repo.indexOf("/"));
    return scopes.has(repo) || scopes.has(owner + "/*");
  } catch { return false; }
}
function requireAllowedRepo(env, repo, context = null) {
  if (!repoAllowed(env, repo, context)) throw new Error("repository_not_allowlisted");
  return repo;
}
const GATEWAY_TASK_STATUS_INTERNAL_URL = "https://gateway.internal/api/internal/mcp/task-status";
const enc = new TextEncoder();
const out = (id, result) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
const err = (id, code, message) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
const eq = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  return diff === 0;
};
const isVerificationToken = (supplied, env) =>
  typeof supplied === "string" && typeof env?.MCP_VERIFY_TOKEN === "string" &&
  env.MCP_VERIFY_TOKEN.length > 0 && eq(supplied, env.MCP_VERIFY_TOKEN);
const isAcceptedDispatchToken = (supplied, env) => {
  if (typeof supplied !== "string" || !supplied) return false;
  const primary = typeof env?.MCP_DISPATCH_TOKEN === "string" ? env.MCP_DISPATCH_TOKEN : "";
  const secondary = typeof env?.MCP_DISPATCH_TOKEN_SECONDARY === "string" ? env.MCP_DISPATCH_TOKEN_SECONDARY : "";
  const matchPrimary = primary ? eq(supplied, primary) : false;
  const matchSecondary = secondary ? eq(supplied, secondary) : false;
  return matchPrimary || matchSecondary || isVerificationToken(supplied, env);
};
const decode64url = value => {
  const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = s + "=".repeat((4 - s.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
};
const encodeB64 = bytes => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};
const encodeB64url = bytes => encodeB64(bytes).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
const validRef = s => typeof s === "string" && s.length > 0 && s.length <= 255 && !s.startsWith("-") && !s.includes("..") && !s.includes("//") && /^[A-Za-z0-9._/-]+$/.test(s);
const validPath = p => typeof p === "string" && p.length > 0 && p.length <= 500 && !p.startsWith("/") && !p.split("/").some(x => !x || x === "." || x === "..") &&
  !/(^|\/)\.git(?:\/|$)|(^|\/)\.env(?:$|[./])|(^|\/)(?:\.aws|\.ssh|\.azure|\.gcloud|\.docker|\.kube)(?:\/|$)|(^|\/)(?:secrets?|credentials?|private|certs?|certificates?|keys?|tokens?|backups?)(?:\/|$)|(^|\/)(?:id_rsa|id_ed25519|id_ecdsa|credentials\.json|service-account[^/]*\.json|service[_-]?account[^/]*\.(?:json|ya?ml)|client[_-]?secret[^/]*\.(?:json|ya?ml)|oauth[_-]?token[^/]*\.(?:json|ya?ml))$|(^|\/)(?:secrets?|credentials?|tokens?|private(?:[-_]?key)?|api[-_]?keys?)(?:\.(?:json|ya?ml|toml|ini|txt|env|config|db))?$|(^|\/)(?:\.npmrc|\.pypirc|\.netrc|\.git-credentials|kubeconfig)$|\.(?:pem|p12|pfx|key|keystore|jks)$|(^|\/)[^/]*\.(?:secret|token|credentials)(?:\.[^/]*)?$|_\.key|_token_|_secret[^/]*$/i.test(p);
async function gh(path, token, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "my-github-mcp",
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch {}
  return { response, data, raw };
}

const TRUSTED_WORKFLOW_BLOB_SHA = Object.freeze({
  ".github/workflows/controlled-workflow-dispatch-relay.yml": "94c891633e3f653d4e586e5059e7da18e1d6a67a",
  ".github/workflows/workspace-runner.yml": "67ccc5cbca73b0462255d7a1d7c31b8f9e792085",
  "scripts/runner-execute-sandbox.mjs": "51cab40c081b0b7afb37fb649bb2e14ba850ea17",
  "scripts/runner-log-policy.mjs": "000c82dceeca21a891d65dc623b0af4f330f394e",
  "scripts/runner-collect-results.mjs": "d2f92d7f4e2dc372eaa2c87fafb77a77c1165707",
  "scripts/runner-stage-workspace.sh": "030b1b9139776dd7837468b268ce4b95f16e58d1",
  "scripts/runner-verify-patch-blob.sh": "ac82a002800ce20db81b943217bb895fd37b0726",
});
function decodeWorkflowContent(encoded) {
  const binary = atob(String(encoded || "").replace(/\s/g, ""));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
export async function repositoryFileSource(token, repo, path) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const result = await gh("/repos/" + repo + "/contents/" + encodedPath + "?ref=main", token);
  let bytes = null;
  let expectedSha = "";
  if (result.response.ok && result.data && result.data.encoding === "base64" && typeof result.data.content === "string" && result.data.content.trim()) {
    bytes = decodeWorkflowContent(result.data.content);
    expectedSha = String(result.data.sha || "");
  } else {
    const ref = await gh("/repos/" + repo + "/git/ref/heads/main", token);
    const commitSha = String(ref.data?.object?.sha || "");
    if (!ref.response.ok || !/^[0-9a-f]{40}$/.test(commitSha)) throw new Error("repository_ref_unavailable:" + path + ":http_" + ref.response.status);
    const commit = await gh("/repos/" + repo + "/git/commits/" + commitSha, token);
    const treeSha = String(commit.data?.tree?.sha || "");
    if (!commit.response.ok || !/^[0-9a-f]{40}$/.test(treeSha)) throw new Error("repository_tree_unavailable:" + path + ":http_" + commit.response.status);
    const tree = await gh("/repos/" + repo + "/git/trees/" + treeSha + "?recursive=1", token);
    if (!tree.response.ok || !Array.isArray(tree.data?.tree)) throw new Error("repository_tree_read_failed:" + path + ":http_" + tree.response.status);
    const entry = tree.data.tree.find(item => item.path === path && item.type === "blob" && /^[0-9a-f]{40}$/.test(String(item.sha || "")));
    if (!entry) throw new Error("repository_path_not_found:" + path);
    expectedSha = entry.sha;
    const blob = await gh("/repos/" + repo + "/git/blobs/" + expectedSha, token);
    if (!blob.response.ok || blob.data?.encoding !== "base64" || typeof blob.data?.content !== "string") throw new Error("repository_blob_read_failed:" + path + ":http_" + blob.response.status);
    bytes = decodeWorkflowContent(blob.data.content);
  }
  const prefix = enc.encode("blob " + bytes.length + "\0");
  const payload = new Uint8Array(prefix.length + bytes.length);
  payload.set(prefix); payload.set(bytes, prefix.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", payload));
  const blobSha = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
  if (!/^[0-9a-f]{40}$/.test(expectedSha) || blobSha !== expectedSha) throw new Error("repository_blob_sha_mismatch:" + path);
  const trustedBlobSha = TRUSTED_WORKFLOW_BLOB_SHA[path];
  if (trustedBlobSha && blobSha !== trustedBlobSha) throw new Error("trusted_workflow_anchor_mismatch:" + path);
  return new TextDecoder().decode(bytes).replace(/\r\n/g, "\n").replace(/\\n/g, "\n");
}
async function workflowSource(token, repo, filename) {
  return await repositoryFileSource(token, repo, ".github/workflows/" + filename);
}
function relaySourceContractValid(source) {
  const checks = [
    /^name:\s*controlled-workflow-dispatch-relay\s*$/m,
    /^run-name:.*inputs\.request_id/m,
    /on:\s*\n\s+workflow_dispatch:/,
    /target_workflow:/, /target_ref:/, /target_inputs:/, /request_id:/,
    /permissions:\s*\n\s+actions:\s*write\s*\n\s+contents:\s*read/,
    /github\.actor\s*==\s*github\.repository_owner/,
    /actor != repo\.split\("\/", 1\)\[0\]/,
    /relay_repository_scope_denied/,
    /relay_actor_not_authorized/,
    /mcp-\[0-9a-f\]\{48\}/,
    /workspace-runner\.yml/, /git-ops-runner\.yml/, /ci\.yml/,
    /relay_git_ops_input_schema_invalid/, /relay_git_ops_source_branch_denied/, /relay_git_ops_resolution_invalid/,
    /GIT_OPS_RELAY_HMAC_SECRET/, /hmac\.new\(/, /expires_at/, /signature/,
    /relay_workspace_runner_input_schema_invalid/,
    /patch_blob_sha/,
    /relay_workspace_patch_blob_sha_invalid/,
    /relay_workspace_branch_scope_denied/,
    /relay_ci_input_schema_invalid/,
    /relay_duplicate_request_id/,
    /actions\/workflows\//,
    /target_dispatch_accepted=true/
  ];
  const text = String(source || "");
  return checks.every(pattern => pattern.test(text)) &&
    !/github\.actor\s*==\s*['"]openmanus-gateway-app\[bot\]['"]/.test(text) &&
    !/^\s+contents:\s*write\s*$/m.test(String(source || "")) &&
    !/^\s+issue_comment:/m.test(String(source || ""));
}
function gitOpsRunnerBotContractReserved(runnerWorkflowSource) {
  // #106 changes the Relay-dispatched Runner actor to github-actions[bot].
  // Accept either the current Owner gate (main, #103) or the #106 bot gate so
  // landing #104 and #106 in either order keeps dispatch contracts valid.
  const text = String(runnerWorkflowSource || "");
  const ownerGate = "if: github.event_name == 'workflow_dispatch' && github.actor == github.repository_owner";
  const botGate = "if: github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]'";
  return (text.includes(ownerGate) || text.includes(botGate)) &&
    !text.includes("openmanus-gateway-app[bot]");
}
function workbenchSourceContractValid(source, validator, runnerScript) {
  const workflowChecks = [
    /permissions:\s*\{\}/,
    /^name:\s*workbench-github-write\s*$/m,
    /contents:\s*write/,
    /actions:\s*read/,
    /id-token:\s*write/,
    /TRIGGER_ACTOR:\s*\$\{\{\s*github\.actor\s*\}\}/,
    /python3 scripts\/workbench-github-write-validate\.py/,
    /python3 scripts\/runner-log-stream\.py/,
    /GATEWAY_RUNNER_LOG_URL:\s*https:\/\//,
    /git apply --check/,
    /git push origin --delete/, /actions\/upload-artifact@v4/
  ];
  const validatorChecks = [
    /v\["TRIGGER_ACTOR"\] != ["']github-actions\[bot\]["']/,
    /mcp-\[0-9a-f\]\{48\}/,
    /"patch_file"/, /"delete_branch"/, /expected_branch_sha/,
    /diff_paths != \[\(path, path\)\]/,
    /Direct main mutation via merge_branch\/rollback is forbidden/
  ];
  const runnerChecks = [
    /ACTIONS_ID_TOKEN_REQUEST_URL/,
    /ACTIONS_ID_TOKEN_REQUEST_TOKEN/,
    /openmanus-runner-log-v1/,
    /source_sequence/,
    /source_attempt/,
    /GITHUB_RUN_ID/,
    /GITHUB_RUN_ATTEMPT/,
    /GITHUB_SHA/
  ];
  const checkoutIndex = String(source || "").indexOf("Checkout trusted validator source");
  const validationIndex = String(source || "").indexOf("Validate request and task scope");
  const writeIndex = String(source || "").indexOf("\n  write:");
  return workflowChecks.every(pattern => pattern.test(source)) &&
    validatorChecks.every(pattern => pattern.test(String(validator || ""))) &&
    runnerChecks.every(pattern => pattern.test(String(runnerScript || ""))) &&
    checkoutIndex >= 0 && validationIndex > checkoutIndex && writeIndex > validationIndex &&
    /needs:\s*validate/.test(source) &&
    /Validate negative operation in the reusable Target workflow Job/.test(source) &&
    (source.match(/^\s+contents:\s*write\s*$/gm) || []).length === 1;
}
function workflowRunCorrelationValid(source) {
  const start = String(source || "").indexOf("workflow_dispatch:");
  if (start < 0) return false;
  const tail = String(source || "").slice(start);
  const permissions = tail.search(/^permissions:/m);
  const jobs = tail.search(/^jobs:/m);
  const end = [permissions, jobs].filter(value => value >= 0).sort((a, b) => a - b)[0];
  const dispatch = end >= 0 ? tail.slice(0, end) : tail;
  const hasInput = /^\s{4,}request_id:\s*$/m.test(dispatch);
  const hasRunName = /^run-name:[^\n]*request_id/m.test(String(source || ""));
  return hasInput && hasRunName;
}
function gitOpsRunnerContractValid(workflow, runnerScript, evidenceSource) {
  const source = String(workflow || "");
  const script = String(runnerScript || "");
  const evidence = String(evidenceSource || "");
  const workflowChecks = [
    "name: Git Operations Runner", "run-name: Git Ops", "if: github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]'", "source_branch:", "target_branch:",
    "pr_number:", "expected_head_sha:", "resolutions_json:", "request_id:", "expires_at:", "signature:", "options: [rebase, merge, continue]",
    "Verify Relay HMAC before checkout or Git commands", "GIT_OPS_RELAY_HMAC_SECRET", "hmac.compare_digest", "git_ops_relay_signature_mismatch",
    "contents: write", "pull-requests: read", "Checkout trusted Runner source on main", "persist-credentials: false", "test \"$GITHUB_REF\" = \"refs/heads/main\"", "git worktree add -b",
    "node \"$GITHUB_WORKSPACE/integrations/my-github-mcp/git-ops-runner.mjs\"", "integrations/my-github-mcp/git-ops-runner.mjs", "git-ops-result-"
  ];
  const scriptChecks = [
    'new Set(["rebase", "merge", "continue"])', "source_pull_request_not_open",
    "source_branch_not_matching_open_same_repo_pr", "main_source_branch_forbidden",
    'git(cwd, ["rebase", targetRef])', 'git(cwd, ["rebase", "--abort"])',
    "conflict_files", "--force-with-lease=refs/heads/", '"HEAD:refs/heads/" + input.source_branch',
    "pushed_head_mismatch", 'input.operation === "merge"', 'const pushArgs = ["push", "--force-with-lease=refs/heads/"'
  ];
  const evidenceChecks = ["export function validateGitOpsArtifact", "artifact.run_id", "artifact.old_head", "artifact.pr_number", "artifact.push_result", "remoteHead !== expectedRemoteHead", "prHead !== expectedRemoteHead", "prState !=="];
  return workflowChecks.every(value => source.includes(value)) &&
    gitOpsRunnerBotContractReserved(source) &&
    scriptChecks.every(value => script.includes(value)) &&
    evidenceChecks.every(value => evidence.includes(value)) &&
    !/shell_command|commands_json|arbitrary_shell/i.test(source + script + evidence);
}
export function workspaceRunnerSourceContractValid(workflow, executor, logPolicy, collector, stage, patchVerifier) {
  const source = String(workflow || "");
  const run = String(executor || "");
  const policy = String(logPolicy || "");
  const collect = String(collector || "");
  const stageScript = String(stage || "");
  const verifyScript = String(patchVerifier || "");
  const workflowChecks = [
    /^name:\s*Workspace Runner\s*$/m,
    /run-name:.*inputs\.tool_call_id/,
    /cd "\$WORKSPACE_DIR"/,
    /sudo chmod o\+rx "\$WORKSPACE_PARENT"/,
    /test -r "\$WORKSPACE_DIR" && test -x "\$WORKSPACE_DIR"/,
    /GIT_CONFIG_KEY_0=safe\.directory/,
    /git -c safe\.directory=/,
    /Checkout trusted runner scripts from main/,
    /ref: main/,
    /path: \.trusted-runner-main/,
    /Install trusted runner scripts outside the workspace/,
    /TRUSTED_DIR="\$RUNNER_TEMP\/trusted-runner-scripts"/,
    /install -m 0444 "\.trusted-runner-main\/scripts\/\$script" "\$TRUSTED_DIR\/\$script"/,
    /bash "\$RUNNER_TEMP\/trusted-runner-scripts\/runner-verify-patch-blob\.sh"/,
    /"TRUSTED_RUNNER_SCRIPTS=\$RUNNER_TEMP\/trusted-runner-scripts"/,
    /node "\$TRUSTED_RUNNER_SCRIPTS\/runner-execute-sandbox\.mjs"/,
    /"\$RUNNER_TEMP\/trusted-runner-scripts\/runner-collect-results\.mjs"/,
    /TRUSTED_RUNNER_SCRIPTS \+ "\/runner-log-policy\.mjs"/,
    /bash "\$RUNNER_TEMP\/trusted-runner-scripts\/runner-stage-workspace\.sh"/,
    /workspace-exec-sandbox\.stderr/,
    /EXEC_STATUS=\$\{PIPESTATUS\[0\]\}/,
    /if: always\(\)/
  ];
  const executorChecks = [
    /process\.chdir\(workspaceDir\)/,
    /spawn\(binary, args, \{ cwd: workspaceDir/,
    /spawnSync\("git", args, \{\s*cwd: workspaceDir/,
    /runner_task_branch_mismatch/,
    /ensureLog\(index, "stdout"\)/,
    /ensureLog\(index, "stderr"\)/,
    /workspace-exec-result\.json/,
    /stdout:/,
    /stderr:/,
    /allowedGit/,
    /allowedNpm/
  ];
  const policyChecks = [/appendBoundedLog/, /redactLogText/, /createLogBudget/];
  const collectorChecks = [
    /constants\.O_NOFOLLOW/,
    /runner_result_file_list_empty/,
    /runner_result_command_logs_missing/,
    /command-0-stdout\.log/,
    /command-0-stderr\.log/,
    /workspace-exec-result\.json/,
    /collectorError/
  ];
  const stageChecks = [
    /git add -A/,
    /:\(glob,icase\)\*\*\/.env/,
    /:\(glob,icase\)\*\*\/.ssh\/\*\*/,
    /:\(glob,icase\)\*\*\/\*\.pem/,
    /runner_secret_path_must_not_be_committed/,
    /runner_input_must_not_be_committed/
  ];
  const verifyChecks = [/git hash-object/, /patch_blob_sha_mismatch/, /patch_blob_size_out_of_range/];
  // Privileged steps must never execute task-branch scripts: reject any
  // workspace-relative or WORKSPACE_DIR-relative runner script reference.
  // The sparse-checkout list and the .trusted-runner-main install source
  // are the only legitimate "scripts/runner-*" mentions.
  const workspaceScriptRef = /(?:bash|node|import)[^\n]*(?:\$WORKSPACE_DIR|\$GITHUB_WORKSPACE|(?<![\w./-])\.?\/?scripts)\/runner-|from\s+"\.\/scripts\/runner-/;
  return workflowChecks.every((pattern) => pattern.test(source)) &&
    executorChecks.every((pattern) => pattern.test(run)) &&
    policyChecks.every((pattern) => pattern.test(policy)) &&
    collectorChecks.every((pattern) => pattern.test(collect)) &&
    stageChecks.every((pattern) => pattern.test(stageScript)) &&
    verifyChecks.every((pattern) => pattern.test(verifyScript)) &&
    !workspaceScriptRef.test(source) &&
    !/arbitrary_shell|shell_command/i.test(source + run);
}
async function assertDispatchContracts(token, repo, targetWorkflow) {
  const relay = await workflowSource(token, repo, RELAY);
  if (!relaySourceContractValid(relay)) throw new Error("relay_workflow_contract_invalid");
  const target = await workflowSource(token, repo, targetWorkflow);
  if (targetWorkflow === "workbench-github-write.yml") {
    const validator = await repositoryFileSource(token, repo, "scripts/workbench-github-write-validate.py");
    const runnerScript = await repositoryFileSource(token, repo, "scripts/runner-log-stream.py");
    if (!workbenchSourceContractValid(target, validator, runnerScript)) throw new Error("workbench_write_workflow_contract_invalid");
  } else if (targetWorkflow === "git-ops-runner.yml") {
    const runnerScript = await repositoryFileSource(token, repo, "integrations/my-github-mcp/git-ops-runner.mjs");
    const evidenceSource = await repositoryFileSource(token, repo, "integrations/my-github-mcp/git-ops-evidence.mjs");
    if (!gitOpsRunnerContractValid(target, runnerScript, evidenceSource)) throw new Error("git_ops_runner_contract_invalid");
  } else if (targetWorkflow === "workspace-runner.yml") {
    const executor = await repositoryFileSource(token, repo, "scripts/runner-execute-sandbox.mjs");
    const logPolicy = await repositoryFileSource(token, repo, "scripts/runner-log-policy.mjs");
    const collector = await repositoryFileSource(token, repo, "scripts/runner-collect-results.mjs");
    const stage = await repositoryFileSource(token, repo, "scripts/runner-stage-workspace.sh");
    const patchVerifier = await repositoryFileSource(token, repo, "scripts/runner-verify-patch-blob.sh");
    if (!workspaceRunnerSourceContractValid(target, executor, logPolicy, collector, stage, patchVerifier)) throw new Error("workspace_runner_source_contract_invalid");
  } else if (!workflowRunCorrelationValid(target)) {
    throw new Error("target_workflow_missing_request_id_correlation_contract");
  }
  return target;
}
async function directBearerContext(env, operation, args = {}) {
  if (!env || typeof env.GATEWAY_GITHUB_TOKEN !== "string" || !env.GATEWAY_GITHUB_TOKEN.trim()) {
    throw new Error("direct_bearer_github_token_unavailable");
  }
  const taskId = "task-mcp-" + crypto.randomUUID();
  let suppliedRequestId = "";
  if (operation === "dispatch_workflow") {
    const outerRequestId = String(args?.request_id ?? "").trim();
    const innerRequestId = String(args?.target_inputs?.request_id ?? "").trim();
    if (outerRequestId && innerRequestId && outerRequestId !== innerRequestId) {
      throw new Error("request_id_mismatch");
    }
    suppliedRequestId = outerRequestId || innerRequestId;
    if (suppliedRequestId && !/^mcp-[0-9a-f]{48}$/.test(suppliedRequestId)) throw new Error("invalid_request_id");
  }
  const random = crypto.getRandomValues(new Uint8Array(24));
  const requestId = suppliedRequestId || "mcp-" + Array.from(random, value => value.toString(16).padStart(2, "0")).join("");
  return {
    installation_token: env.GATEWAY_GITHUB_TOKEN, repo: (args.repo || configuredDefaultRepo(env)), task_id: taskId,
    request_id: requestId, operation, branch: "", base_ref: "main",
    expected_head_sha: "", expected_blob_sha: "", allowed_paths: ["*"],
    direct_bearer: true
  };
}
async function prepareDirectBearerContext(env, name, args) {
  if (name === "direct_main_write") return directBearerContext(env, name, args);
  const context = await directBearerContext(env, name, args);
  if (name === "get_branch_protection") {
    context.repo = requireAllowedRepo(env, (args.repo || configuredDefaultRepo(env)));
    if (!validRef(args.branch)) throw new Error("invalid_branch");
    context.operation = "get_branch_protection";
    context.internal_tool = "get_branch_protection";
    context.branch = args.branch;
  } else if (name === "dispatch_workflow") {
    const inputs = args.target_inputs && typeof args.target_inputs === "object" && !Array.isArray(args.target_inputs) ? args.target_inputs : {};
    const op = String(inputs.operation || "").toLowerCase();
    if (["merge", "merge_pr", "merge_branch", "rollback"].includes(op)) throw new Error("merge_operations_forbidden");
    if (["create_branch", "update_file", "patch_file", "delete_file", "delete_branch"].includes(op) && String(inputs.branch || "") === "main") {
      throw new Error("direct_main_write_forbidden");
    }
    if (["update_file", "patch_file", "delete_file"].includes(op) && !validPath(inputs.path)) throw new Error("invalid_or_protected_file_path");
    context.repo = requireAllowedRepo(env, (args.repo || configuredDefaultRepo(env)));
    if (inputs.repo && inputs.repo !== context.repo) throw new Error("repository_outside_authorized_context");
    context.operation = "dispatch_workflow";
    context.branch = String(args.target_ref || "main");
  } else if (name === "get_file") {
    context.repo = requireAllowedRepo(env, (args.repo || configuredDefaultRepo(env)));
    context.branch = String(args.branch || "main");
  } else if (name === "update_file") {
    context.repo = requireAllowedRepo(env, (args.repo || configuredDefaultRepo(env)));
    const targetBranch = String(args.branch || "");
    if (!targetBranch || !validRef(targetBranch)) throw new Error("non_main_branch_required");
    if (targetBranch === "main") throw new Error("direct_main_write_forbidden");
    if (!validPath(args.path)) throw new Error("invalid_or_protected_file_path");
    const branchResult = await gh("/repos/" + context.repo + "/branches/" + encodeURIComponent(targetBranch), context.installation_token);
    if (!branchResult.response.ok || !/^[0-9a-f]{40}$/.test(String(branchResult.data?.commit?.sha || ""))) {
      throw new Error("branch_lookup_failed_http_" + branchResult.response.status);
    }
    const filePath = "/repos/" + context.repo + "/contents/" + args.path.split("/").map(encodeURIComponent).join("/") +
      "?ref=" + encodeURIComponent(targetBranch);
    const fileResult = await gh(filePath, context.installation_token);
    if (fileResult.response.ok && !/^[0-9a-f]{40}$/.test(String(fileResult.data?.sha || ""))) throw new Error("file_blob_sha_invalid");
    if (!fileResult.response.ok && fileResult.response.status !== 404) throw new Error("file_lookup_failed_http_" + fileResult.response.status);
    context.operation = "update_file";
    context.branch = targetBranch;
    context.expected_head_sha = String(branchResult.data.commit.sha);
    context.expected_blob_sha = fileResult.response.ok ? String(fileResult.data.sha) : "";
  } else if (GENERIC_TOOL_NAMES.has(name)) {
    const accountTools=["list_repos","search_repos","get_rate_limit","codespaces_list","deploy_verify","log_search"],repo=(args.repo||configuredDefaultRepo(env));
    if(!accountTools.includes(name))requireAllowedRepo(env,repo);
    context.repo=repo;context.operation=name;
  } else { throw new Error("direct_bearer_tool_not_supported"); }
  return context;
}
async function canonicalBodyDigest(toolName, args) {
  const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])])) : value;
  const bytes = enc.encode(JSON.stringify(normalize({ name: toolName, arguments: args || {} })));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
}
async function deriveContextAesKey(secret, usage) {
  const material = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("openmanus-blob-installation-token-v1"), info: enc.encode("my-github-mcp-context-token") }, material, { name: "AES-GCM", length: 256 }, false, [usage]);
}
async function consumeSignedNonce(env, nonce, exp) {
  const namespace = blobUploadNamespace(env);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(nonce)));
  const id = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
  const response = await namespace.get(namespace.idFromName("nonce:" + id)).fetch("https://blob-upload.internal/", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "consume_nonce", expires_at: exp * 1000 }),
  });
  const result = await response.json();
  if (!result?.ok) throw new Error("signed_nonce_replayed");
}
async function verifyContext(request, env, toolName, args) {
  const payload = request.headers.get("X-Openmanus-Context") || "";
  const signature = request.headers.get("X-Openmanus-Signature") || "";
  const verificationKeys = [env?.MCP_DISPATCH_TOKEN, env?.MCP_DISPATCH_TOKEN_SECONDARY].filter(value => typeof value === "string" && value.length > 0);
  if (!payload || !signature || verificationKeys.length === 0) throw new Error("signed_gateway_context_required");
  try {
    const signatureBytes = decode64url(signature), matches = [];
    for (const secret of verificationKeys) {
      const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      if (await crypto.subtle.verify("HMAC", key, signatureBytes, enc.encode(payload))) matches.push(secret);
    }
    if (!matches.length) throw new Error("signature_invalid");
    const context = JSON.parse(new TextDecoder().decode(decode64url(payload)));
    const now = Math.floor(Date.now() / 1000);
    if (context.aud !== "my-github-mcp" || !Number.isInteger(context.exp) || context.exp < now - 2 || context.exp > now + 62 ||
        !Number.isInteger(context.iat) || context.iat > now + 2 || context.iat < now - 62 || context.exp <= context.iat || context.exp - context.iat > 60 ||
        !/^[-A-Za-z0-9_.]+\/[-A-Za-z0-9_.]+$/.test(String(context.repo || "")) || !repoAllowed(env, context.repo, context) ||
        typeof context.user !== "string" || !context.user || typeof context.installation_id !== "string" || !context.installation_id ||
        typeof context.installation_token_ciphertext !== "string" || !context.installation_token_ciphertext ||
        typeof context.installation_token_iv !== "string" || !context.installation_token_iv ||
        typeof context.task_id !== "string" || !context.task_id || typeof context.request_id !== "string" ||
        !/^[A-Za-z0-9._:-]{8,160}$/.test(context.request_id) || typeof context.nonce !== "string" || !/^[0-9a-f-]{36}$/i.test(context.nonce) ||
        context.body_sha256 !== await canonicalBodyDigest(toolName, args) ||
        !Array.isArray(context.allowed_paths) || context.allowed_paths.length > 500 || context.allowed_paths.some(path => !validPath(path)) ||
        (context.expected_branch_sha !== undefined && !/^[0-9a-f]{40}$/.test(String(context.expected_branch_sha))) ||
        (context.internal_workbench === true && context.repo !== configuredDefaultRepo(env)) ||
        (context.reconcile_only !== undefined && typeof context.reconcile_only !== "boolean")) throw new Error("gateway_context_invalid");
    const aesKey = await deriveContextAesKey(matches[0], "decrypt");
    context.installation_token = new TextDecoder().decode(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: decode64url(context.installation_token_iv) }, aesKey, decode64url(context.installation_token_ciphertext)));
    await consumeSignedNonce(env, context.nonce, context.exp);
    return context;
  } catch { throw new Error("signed_gateway_context_invalid"); }
}
const MAX_ARTIFACT_ARCHIVE_BYTES = 30 * 1024 * 1024;
const MAX_ARTIFACT_ENTRY_BYTES = 6 * 1024 * 1024;
const MAX_ARTIFACT_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_ARTIFACT_ENTRIES = 64;
async function readZipEntryLimited(stream, maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("artifact_zip_entry_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
async function unzipTextEntries(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 22 || arrayBuffer.byteLength > MAX_ARTIFACT_ARCHIVE_BYTES) {
    throw new Error("artifact_zip_archive_size_invalid");
  }
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("artifact_zip_directory_missing");
  const count = view.getUint16(eocd + 10, true);
  if (count > MAX_ARTIFACT_ENTRIES) throw new Error("artifact_zip_entry_count_exceeded");
  let cursor = view.getUint32(eocd + 16, true);
  const files = Object.create(null);
  let totalUncompressedBytes = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) throw new Error("artifact_zip_entry_invalid");
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > bytes.length || localOffset + 30 > bytes.length) throw new Error("artifact_zip_entry_bounds_invalid");
    const name = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(nameStart, nameEnd));
    if (!name || name.startsWith("/") || name.includes("\\") || name.split("/").some(part => part === ".." || part === "." || part === "")) {
      throw new Error("artifact_zip_entry_name_invalid");
    }
    if (Object.hasOwn(files, name)) throw new Error("artifact_zip_entry_duplicate");
    if (compressedSize > MAX_ARTIFACT_ENTRY_BYTES) throw new Error("artifact_zip_compressed_entry_too_large");
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.length) throw new Error("artifact_zip_data_bounds_invalid");
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    let raw;
    if (method === 0) raw = compressed;
    else if (method === 8) {
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      raw = await readZipEntryLimited(stream, MAX_ARTIFACT_ENTRY_BYTES);
    } else throw new Error("artifact_zip_compression_unsupported");
    if (raw.byteLength > MAX_ARTIFACT_ENTRY_BYTES) throw new Error("artifact_zip_entry_too_large");
    totalUncompressedBytes += raw.byteLength;
    if (totalUncompressedBytes > MAX_ARTIFACT_TOTAL_BYTES) throw new Error("artifact_zip_total_uncompressed_too_large");
    files[name] = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

async function verifyWorkspaceLogManifest(files) {
  let manifest;
  try { manifest = JSON.parse(String(files["workspace-exec-manifest.json"] || "")); } catch { throw new Error("workspace_log_manifest_invalid"); }
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.length > MAX_ARTIFACT_ENTRIES) {
    throw new Error("workspace_log_manifest_invalid");
  }
  const actualNames = Object.keys(files).filter(name => /^command-\d+-(stdout|stderr)\.log$/.test(name)).sort();
  const expectedNames = manifest.files.map(item => String(item?.name || "")).sort();
  if (actualNames.length !== expectedNames.length || actualNames.some((name, index) => name !== expectedNames[index])) {
    throw new Error("workspace_log_manifest_file_set_mismatch");
  }
  const verified = [];
  let totalBytes = 0;
  for (const entry of manifest.files) {
    const content = files[entry.name];
    if (typeof content !== "string") throw new Error("workspace_log_manifest_file_missing");
    const bytes = enc.encode(content);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
    const lines = content.split("\n").length;
    if (Number(entry.size_bytes) !== bytes.byteLength || Number(entry.total_lines) !== lines || String(entry.sha256 || "") !== sha256) {
      throw new Error("workspace_log_manifest_integrity_mismatch");
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_ARTIFACT_TOTAL_BYTES) throw new Error("workspace_log_manifest_total_size_exceeded");
    verified.push({ name: entry.name, size_bytes: bytes.byteLength, total_lines: lines, sha256 });
  }
  return { files: verified, total_bytes: totalBytes, manifest_sha256: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(files["workspace-exec-manifest.json"]))), value => value.toString(16).padStart(2, "0")).join("") };
}
async function downloadWorkbenchArtifact(token, repo, runId, requestId) {
  const listing = await gh("/repos/" + repo + "/actions/runs/" + encodeURIComponent(runId) + "/artifacts?per_page=100", token);
  if (!listing.response.ok) return null;
  const artifact = (listing.data?.artifacts || []).find(item => item.name === "workbench-result-" + requestId && !item.expired);
  if (!artifact) return null;
  const response = await fetch(API + "/repos/" + repo + "/actions/artifacts/" + encodeURIComponent(artifact.id) + "/zip", {
    headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "my-github-mcp" }
  });
  if (!response.ok) return null;
  const files = await unzipTextEntries(await response.arrayBuffer());
  let result = null;
  try { result = JSON.parse(files["workbench-result.json"] || "null"); } catch {}
  return { result, log: String(files["workbench-run.log"] || "").slice(-12000) };
}
async function downloadGitOpsArtifact(token, repo, runId, requestId) {
  const listing = await gh("/repos/" + repo + "/actions/runs/" + encodeURIComponent(runId) + "/artifacts?per_page=100", token);
  if (!listing.response.ok) return null;
  const artifact = (listing.data?.artifacts || []).find(item => item.name === "git-ops-result-" + requestId && !item.expired);
  if (!artifact) return null;
  const response = await fetch(API + "/repos/" + repo + "/actions/artifacts/" + encodeURIComponent(artifact.id) + "/zip", {
    headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "my-github-mcp" },
    redirect: "manual"
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (!location || !location.startsWith("https://")) return null;
    const archive = await fetch(location, { redirect: "error" });
    if (!archive.ok) return null;
    const files = await unzipTextEntries(await archive.arrayBuffer());
    let result = null;
    try { result = JSON.parse(files["git-ops-result.json"] || "null"); } catch {}
    return { result, log: String(files["git-ops-result.json"] || "").slice(-12000) };
  }
  if (!response.ok) return null;
  const files = await unzipTextEntries(await response.arrayBuffer());
  let result = null;
  try { result = JSON.parse(files["git-ops-result.json"] || "null"); } catch {}
  return { result, log: String(files["git-ops-result.json"] || "").slice(-12000) };
}
async function fetchRunJobs(token, repo, runId) {
  if (!runId) return { available: false, jobs: [], error: "run_id_missing" };
  try {
    const result = await gh("/repos/" + repo + "/actions/runs/" + encodeURIComponent(runId) + "/jobs?per_page=100", token);
    if (!result.response.ok) return { available: false, jobs: [], error: "jobs_lookup_failed_http_" + result.response.status };
    return {
      available: true,
      jobs: (result.data?.jobs || []).slice(0, 100).map(job => ({
        id: job.id, name: String(job.name || ""), status: String(job.status || ""),
        conclusion: job.conclusion || null,
        steps: (Array.isArray(job.steps) ? job.steps : []).map(step => ({
          name: String(step.name || ""), status: String(step.status || ""), conclusion: step.conclusion || null
        }))
      }))
    };
  } catch {
    return { available: false, jobs: [], error: "jobs_lookup_failed" };
  }
}
async function findRun(token, repo, workflow, requestId, branch = "main") {
  const branchFilter = branch ? "&branch=" + encodeURIComponent(branch) : "";
  const path = "/repos/" + repo + "/actions/workflows/" + encodeURIComponent(workflow) +
    "/runs?event=workflow_dispatch" + branchFilter + "&per_page=100";
  const result = await gh(path, token);
  if (!result.response.ok) throw new Error("workflow_run_lookup_failed_http_" + result.response.status);
  return (result.data?.workflow_runs || []).find(run => String(run.display_title || "").includes(requestId)) || null;
}
async function assertTargetRefExists(token, repo, targetRef) {
  const ref = String(targetRef || "");
  if (/^[0-9a-f]{40}$/i.test(ref)) return;
  const suffix = ref.split("/").map(encodeURIComponent).join("/");
  const [branch, tag] = await Promise.all([
    gh("/repos/" + repo + "/git/ref/heads/" + suffix, token),
    gh("/repos/" + repo + "/git/ref/tags/" + suffix, token)
  ]);
  if (branch.response.ok || tag.response.ok) return;
  if (branch.response.status === 404 && tag.response.status === 404) {
    throw new Error("target_ref_not_found:" + ref);
  }
  const status = branch.response.status !== 404 ? branch.response.status : tag.response.status;
  throw new Error("target_ref_lookup_failed_http_" + status);
}
async function dispatchThroughRelay(env, context, targetWorkflow, targetRef, targetInputs) {
  if (!/^[A-Za-z0-9._-]+\.ya?ml$/i.test(targetWorkflow) || !validRef(targetRef) ||
      !targetInputs || typeof targetInputs !== "object" || Array.isArray(targetInputs)) {
    throw new Error("invalid_dispatch_arguments");
  }
  // The controlled Relay only dispatches allowlisted workflows from main;
  // reject anything else here instead of forwarding it to a gateway bridge.
  if (targetRef !== "main") throw new Error("dispatch_target_ref_must_be_main");
  const repo = requireAllowedRepo(env, context.repo, context);
  if (targetInputs.repo && targetInputs.repo !== repo) throw new Error("repository_outside_authorized_context");
  await assertDispatchContracts(context.installation_token, repo, targetWorkflow);
  if (targetWorkflow === "workbench-github-write.yml" && repo !== configuredDefaultRepo(env)) throw new Error("workbench_write_is_fixed_to_gateway_repository");
  const inputs = { ...targetInputs };
  if (targetWorkflow !== "workbench-github-write.yml") {
    if (inputs.request_id && inputs.request_id !== context.request_id) throw new Error("request_id_mismatch");
    inputs.request_id = context.request_id;
  }
  if (targetWorkflow === "workbench-github-write.yml") {
    if (context.operation !== "update_file" && context.internal_workbench !== true) throw new Error("workbench_target_requires_server_generated_operation");
    if (inputs.request_id && inputs.request_id !== context.request_id) throw new Error("request_id_mismatch");
    if (inputs.repo !== configuredDefaultRepo(env) || inputs.branch !== context.branch ||
        inputs.expected_head_sha !== context.expected_head_sha ||
        String(inputs.base_ref || "main") !== String(context.base_ref || "main")) {
      throw new Error("workbench_target_scope_or_expected_sha_mismatch");
    }
    let allowed = [];
    try { allowed = JSON.parse(String(inputs.allowed_paths_json || "[]")); } catch {}
    if (!Array.isArray(allowed) || JSON.stringify([...allowed].sort()) !== JSON.stringify([...context.allowed_paths].sort())) {
      throw new Error("workbench_allowed_paths_mismatch");
    }
    if (!["create_branch", "update_file", "patch_file", "delete_file", "delete_branch", "merge_branch", "rollback"].includes(String(inputs.operation || ""))) {
      throw new Error("unsupported_workbench_operation");
    }
    if (!/^[0-9a-f]{40}$/.test(String(inputs.expected_head_sha || "")) ||
        String(inputs.expected_head_sha) !== String(context.expected_head_sha || "")) {
      throw new Error("workbench_expected_head_sha_mismatch");
    }
    if (["update_file", "patch_file", "delete_file"].includes(String(inputs.operation || ""))) {
      if (!context.allowed_paths.includes("*") && !context.allowed_paths.includes(String(inputs.path || ""))) throw new Error("workbench_path_outside_manifest");
      if (String(inputs.expected_blob_sha || "") !== String(context.expected_blob_sha || "")) throw new Error("workbench_blob_sha_mismatch");
    }
    if (inputs.operation === "merge_branch") {
      if (!/^[0-9a-f]{40}$/.test(String(inputs.expected_branch_sha || "")) ||
          String(inputs.expected_branch_sha) !== String(context.expected_branch_sha || "")) {
        throw new Error("workbench_expected_branch_sha_mismatch");
      }
    }
    if (["merge_branch", "rollback"].includes(String(inputs.operation || "")) && context.confirmed !== true) {
      throw new Error("explicit_main_write_confirmation_required");
    }
    inputs.request_id = context.request_id;
  }
  const serialized = JSON.stringify(inputs);
  if (serialized.length > 64000) throw new Error("target_inputs_exceed_workflow_dispatch_limit");
  await assertTargetRefExists(context.installation_token, repo, targetRef);
  let relayRun = await findRun(context.installation_token, repo, RELAY, context.request_id, "main");
  let targetRun = null;
  if (!relayRun) {
    if (context.reconcile_only === true) {
      return {
        accepted: false,
        repository: repo,
        workflow: RELAY,
        dispatch_ref: "main",
        target_workflow: targetWorkflow,
        target_ref: targetRef,
        request_id: context.request_id,
        run_id: null,
        run_url: null,
        relay_run_id: null,
        relay_run_url: null,
        target_run_id: null,
        target_run_url: null,
        target_run_pending: true,
        status: "queued",
        conclusion: null,
        head_sha: null,
        commit_sha: null,
        artifact_result: null,
        artifact_log: "",
        jobs: [],
        jobs_available: false,
        jobs_error: "",
        relay_jobs: [],
        relay_jobs_available: false,
        evidence_valid: false,
        evidence_error: "relay_run_pending_no_redispatch"
      };
    }
    const dispatched = await gh("/repos/" + repo + "/actions/workflows/" + RELAY + "/dispatches", context.installation_token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ref: "main",
        inputs: {
          target_workflow: targetWorkflow,
          target_ref: targetRef,
          target_inputs: serialized,
          request_id: context.request_id
        }
      })
    });
    if (dispatched.response.status !== 204 && dispatched.response.status !== 200) {
      throw new Error("relay_dispatch_rejected_http_" + dispatched.response.status);
    }
    for (let i = 0; i < 8; i++) {
      relayRun = await findRun(context.installation_token, repo, RELAY, context.request_id, "main");
      if (relayRun) break;
      await new Promise(resolve => setTimeout(resolve, 750));
    }
  }
  // Wait for the relay verdict before hunting for the target run: a relay
  // rejection (bad task_id, scope denial) otherwise surfaces only as a
  // three-minute runner-claim timeout on the caller side.
  for (let i = 0; i < 40 && relayRun && relayRun.status !== "completed"; i++) {
    await new Promise(resolve => setTimeout(resolve, 750));
    relayRun = await findRun(context.installation_token, repo, RELAY, context.request_id, "main") || relayRun;
  }
  const targetBranchFilter = /^[0-9a-f]{40}$/i.test(targetRef) ? "" : targetRef;
  for (let i = 0; i < 8; i++) {
    targetRun = await findRun(context.installation_token, repo, targetWorkflow, context.request_id, targetBranchFilter);
    if (targetRun) break;
    await new Promise(resolve => setTimeout(resolve, 750));
  }
  if (targetWorkflow === "workbench-github-write.yml") {
    for (let i = 0; i < 8 && targetRun && targetRun.status !== "completed"; i++) {
      await new Promise(resolve => setTimeout(resolve, 750));
      targetRun = await findRun(context.installation_token, repo, targetWorkflow, context.request_id, targetBranchFilter);
    }
  } else if (targetWorkflow === "git-ops-runner.yml") {
    for (let i = 0; i < 45 && targetRun && targetRun.status !== "completed"; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      targetRun = await findRun(context.installation_token, repo, targetWorkflow, context.request_id, targetBranchFilter);
    }
  }
  let artifact = null;
  let gitOpsArtifact = null;
  if (targetRun && targetRun.status === "completed" && targetWorkflow === "workbench-github-write.yml") {
    try { artifact = await downloadWorkbenchArtifact(context.installation_token, repo, targetRun.id, context.request_id); } catch {}
  }
  if (targetRun && targetRun.status === "completed" && targetWorkflow === "git-ops-runner.yml") {
    try { gitOpsArtifact = await downloadGitOpsArtifact(context.installation_token, repo, targetRun.id, context.request_id); } catch {}
  }
  const relayJobs = await fetchRunJobs(context.installation_token, repo, relayRun?.id);
  const targetJobs = await fetchRunJobs(context.installation_token, repo, targetRun?.id);
  const result = artifact?.result || null;
  const gitOpsResult = gitOpsArtifact?.result || null;
  const artifactLog = String(artifact?.log || gitOpsArtifact?.log || "");
  const expectedOperation = String(inputs.operation || "");
  const expectedPath = String(inputs.path || "");
  const artifactPaths = Array.isArray(result?.changed_paths) ? result.changed_paths : [];
  const artifactValid = !!result &&
    result.request_id === context.request_id &&
    result.operation === expectedOperation &&
    result.branch === context.branch &&
    /^[0-9a-f]{40}$/.test(String(result.commit_sha || "")) &&
    (!["update_file", "patch_file", "delete_file"].includes(expectedOperation) || artifactPaths.includes(expectedPath)) &&
    artifactLog.includes("RESULT_COMMIT_SHA=" + String(result.commit_sha || "")) &&
    artifactLog.includes("RESULT_REQUEST_ID=" + context.request_id);
  const targetJobsValid = targetJobs.available && targetJobs.jobs.length > 0 &&
    targetJobs.jobs.every(job => job.status === "completed" && job.conclusion === "success");
  let gitOpsArtifactValid = false;
  if (targetWorkflow === "git-ops-runner.yml" && gitOpsResult && targetRun?.id) {
    // The PR REST view can lag the pushed ref. Keep the six-read budget
    // in a separately tested helper; every mismatch or transient read error
    // consumes one attempt, and exhaustion remains fail-closed.
    gitOpsArtifactValid = await verifyGitOpsArtifactWithRetry({
      attempts: 6,
      delayMs: 1000,
      readEvidence: async () => {
        const [branchState, pullState] = await Promise.all([
          gh("/repos/" + repo + "/branches/" + encodeURIComponent(inputs.source_branch), context.installation_token),
          gh("/repos/" + repo + "/pulls/" + encodeURIComponent(inputs.pr_number), context.installation_token)
        ]);
        return {
          branchOk: branchState.response.ok,
          pullOk: pullState.response.ok,
          remoteHead: branchState.data?.commit?.sha,
          prHead: pullState.data?.head?.sha,
          prState: pullState.data?.state,
          prHeadRef: pullState.data?.head?.ref,
          prBaseRef: pullState.data?.base?.ref
        };
      },
      validate: evidence => evidence.branchOk && evidence.pullOk && validateGitOpsArtifact({
        artifact: gitOpsResult, requestId: context.request_id, repo, inputs, targetRunId: targetRun.id,
        remoteHead: evidence.remoteHead, prHead: evidence.prHead,
        prState: evidence.prState, prHeadRef: evidence.prHeadRef, prBaseRef: evidence.prBaseRef
      })
    });
  }
  const evidenceValid = targetWorkflow === "workbench-github-write.yml"
    ? (!(targetRun && targetRun.status === "completed" && targetRun.conclusion === "success") || (artifactValid && targetJobsValid))
    : targetWorkflow === "git-ops-runner.yml"
      ? (!!targetRun && targetRun.status === "completed" && targetRun.conclusion === "success" && gitOpsArtifactValid && targetJobsValid)
      : !!targetRun;
  const evidenceError = evidenceValid ? "" : targetWorkflow === "workbench-github-write.yml"
    ? [
        !artifactValid ? "artifact_result_or_log_mismatch" : "",
        !targetJobsValid ? (targetJobs.error || "target_jobs_missing_or_not_successful") : ""
      ].filter(Boolean).join(";")
    : targetWorkflow === "git-ops-runner.yml"
      ? [!gitOpsArtifactValid ? "git_ops_result_artifact_invalid_or_missing" : "", !targetJobsValid ? (targetJobs.error || "target_jobs_missing_or_not_successful") : ""].filter(Boolean).join(";")
      : "target_run_not_correlated";
  let status = targetRun?.status || "running";
  let conclusion = targetRun?.conclusion || null;
  if (!targetRun && relayRun?.status === "completed" && relayRun.conclusion && relayRun.conclusion !== "success") {
    throw new Error("relay_protocol_rejected: Relay Run " + String(relayRun.id || "unknown") +
      " concluded " + String(relayRun.conclusion) + " before target workflow " + targetWorkflow + " was created");
  }
  if (targetWorkflow !== "workbench-github-write.yml") {
    if (targetRun) {
      status = targetRun.status || "queued";
      conclusion = targetRun.conclusion || null;
    } else if (relayRun?.status === "completed" && relayRun.conclusion && relayRun.conclusion !== "success") {
      status = "completed";
      conclusion = relayRun.conclusion;
    } else {
      // A successful Relay proves only that GitHub accepted the dispatch.
      // Until the target Run is correlated, never inherit Relay success.
      status = "queued";
      conclusion = null;
    }
  }
  return {
    accepted: true,
    repository: repo,
    workflow: RELAY,
    dispatch_ref: "main",
    target_workflow: targetWorkflow,
    target_ref: targetRef,
    request_id: context.request_id,
    run_id: relayRun?.id || null,
    run_url: relayRun?.html_url || null,
    relay_run_id: relayRun?.id || null,
    relay_run_url: relayRun?.html_url || null,
    target_run_id: targetRun?.id || null,
    target_run_url: targetRun?.html_url || null,
    target_run_pending: !targetRun,
    status,
    conclusion,
    head_sha: targetRun?.head_sha || null,
    commit_sha: artifactValid ? result.commit_sha : null,
    artifact_result: artifactValid ? result : (gitOpsArtifactValid ? gitOpsResult : null),
    artifact_log: artifactLog.slice(-12000),
    jobs: targetJobs.jobs,
    jobs_available: targetJobs.available,
    jobs_error: targetJobs.error || "",
    relay_jobs: relayJobs.jobs,
    relay_jobs_available: relayJobs.available,
    evidence_valid: evidenceValid,
    evidence_error: evidenceError
  };
}
async function fetchBranchProtection(token, repo, branch) {
  const encodedBranch = encodeURIComponent(branch);
  const branchResult = await gh("/repos/" + repo + "/branches/" + encodedBranch, token);
  if (branchResult.response.status === 404) throw new Error("branch_not_found");
  if (branchResult.response.status === 401) throw new Error("installation_token_invalid_or_expired");
  if (branchResult.response.status === 403) throw new Error("repository_contents_read_permission_required");
  if (!branchResult.response.ok) throw new Error("github_branch_lookup_failed_http_" + branchResult.response.status);

  const result = await gh("/repos/" + repo + "/branches/" + encodedBranch + "/protection", token);
  if (result.response.status === 404) return { repository: repo, branch, protected: false, reason: "branch_not_protected" };
  if (result.response.status === 401) throw new Error("installation_token_invalid_or_expired");
  if (result.response.status === 403) throw new Error("administration_read_permission_required");
  if (result.response.status === 422) throw new Error("github_branch_protection_validation_failed");
  if (result.response.status >= 500) throw new Error("github_api_unavailable_http_" + result.response.status);
  if (!result.response.ok || !result.data || typeof result.data !== "object") {
    throw new Error("github_branch_protection_lookup_failed_http_" + result.response.status);
  }

  const protection = result.data;
  const checks = protection.required_status_checks;
  const reviews = protection.required_pull_request_reviews;
  const restrictions = protection.restrictions;
  return {
    repository: repo,
    branch,
    protected: true,
    required_status_checks: checks ? {
      strict: checks.strict === true,
      contexts: Array.isArray(checks.contexts) ? checks.contexts : [],
      checks: Array.isArray(checks.checks) ? checks.checks.map(item => ({ context: item.context || "", app_id: item.app_id ?? null })) : []
    } : null,
    enforce_admins: protection.enforce_admins?.enabled === true,
    required_pull_request_reviews: reviews ? {
      dismiss_stale_reviews: reviews.dismiss_stale_reviews === true,
      require_code_owner_reviews: reviews.require_code_owner_reviews === true,
      required_approving_review_count: Number(reviews.required_approving_review_count || 0),
      require_last_push_approval: reviews.require_last_push_approval === true
    } : null,
    restrictions: restrictions ? {
      users: Array.isArray(restrictions.users) ? restrictions.users.map(item => item.login || item.name || "").filter(Boolean) : [],
      teams: Array.isArray(restrictions.teams) ? restrictions.teams.map(item => item.slug || item.name || "").filter(Boolean) : [],
      apps: Array.isArray(restrictions.apps) ? restrictions.apps.map(item => item.slug || item.name || "").filter(Boolean) : []
    } : null,
    required_linear_history: protection.required_linear_history?.enabled === true,
    allow_force_pushes: protection.allow_force_pushes?.enabled === true,
    allow_deletions: protection.allow_deletions?.enabled === true,
    required_conversation_resolution: protection.required_conversation_resolution?.enabled === true,
    lock_branch: protection.lock_branch?.enabled === true,
    allow_fork_syncing: protection.allow_fork_syncing?.enabled === true,
    required_signatures: protection.required_signatures?.enabled === true
  };
}


const GENERIC_TOOL_NAMES=new Set("direct_main_write get_repo list_repos search_code search_code_context search_repos list_branches get_branch get_branch_protection create_branch delete_branch list_commits list_file_commits get_commit get_ref get_tree create_blob create_tree create_commit update_ref update_file compare_commits get_pr_diff get_check_status batch_patch move_file patch_file create_file delete_file list_directory list_prs get_pr create_pr update_pr close_pr merge_pr list_pr_files list_pr_reviews create_pr_review add_pr_comment list_issues get_issue create_issue update_issue close_issue add_issue_comment list_workflows list_runs get_run list_run_jobs get_job_logs cancel_run rerun_run rerun_failed_jobs list_releases get_release create_release list_tags create_tag list_secret_names set_secret list_variable_names set_variable download_artifact get_rate_limit get_token_permissions codespaces_list get_file_range merge_guard ci_watch deploy_verify log_search git_ops".split(" "));
const validOwnedRepo=v=>typeof v==="string"&&REPO_FULL_NAME_RE.test(v),ep=v=>encodeURIComponent(String(v));
const qp=(path,values)=>{const q=new URLSearchParams();for(const[k,v]of Object.entries(values||{}))if(v!==undefined&&v!==null&&v!=="")q.set(k,String(v));return q.size?path+"?"+q.toString():path;};
const positiveId=(v,k)=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<1)throw new Error("invalid_"+k);return n;};
async function genericGitHubTool(name,args,context,env){
 const token=context?.installation_token;if(typeof token!=="string"||!token)throw new Error("github_token_unavailable");
 if(name==="codespaces_list"){
  const result=await gh("/user/codespaces",token);
  const message=String(result.data?.message||result.raw||"GitHub API request failed").replaceAll(token,"[REDACTED]").replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi,"$1[REDACTED]").replace(/\s+/g," ").slice(0,240);
  if(!result.response.ok)return{status:result.response.status,error:{message}};
  const items=Array.isArray(result.data?.codespaces)?result.data.codespaces:[];
  return{status:result.response.status,count:items.length,codespaces:items.map(item=>({name:String(item.name||""),state:String(item.state||""),repository:String(item.repository?.full_name||"")}))};
 }
 const repo=(args.repo||context.repo||configuredDefaultRepo(env)),account=["list_repos","search_repos","get_rate_limit","codespaces_list"].includes(name);
 if(!account)requireAllowedRepo(env,repo);
 if(context.direct_bearer!==true&&context.repo&&repo!==context.repo)throw new Error("repository_outside_signed_context");
 const rp="/repos/"+repo,bp=b=>rp+"/branches/"+ep(b);
 const api=async(method,path,body)=>{const r=await gh(path,token,body===undefined?{method}:{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});if(!r.response.ok)throw new Error("github_api_http_"+r.response.status+":"+String(r.data?.message||r.raw||"GitHub API request failed").replace(/\s+/g," ").slice(0,180));return r.data;};
 if(name==="get_file_range"){
 if(!validPath(args.path))throw new Error("invalid_file_path");
 const start=Number(args.start_line),end=Number(args.end_line);
 if(!Number.isSafeInteger(start)||start<1)throw new Error("invalid_start_line: start_line must be a positive integer");
 if(!Number.isSafeInteger(end)||end<1||end<start)throw new Error("invalid_end_line: end_line must be an integer greater than or equal to start_line");
 const configured=env?.MCP_FILE_RANGE_MAX_LINES;
 const maxLines=configured===undefined||configured===null||configured===""?200:Number(configured);
 if(!Number.isSafeInteger(maxLines)||maxLines<1||maxLines>2000)throw new Error("file_range_limit_configuration_invalid: MCP_FILE_RANGE_MAX_LINES must be 1..2000");
 const branch=String(args.branch||"main");
 if(!validRef(branch))throw new Error("invalid_branch");
 const filePath=rp+"/contents/"+args.path.split("/").map(ep).join("/")+"?ref="+ep(branch);
 const result=await gh(filePath,token,{headers:{Accept:"application/vnd.github.raw"}});
 if(!result.response.ok)throw new Error("file_read_failed_http_"+result.response.status+": "+String(result.data?.message||result.raw||"GitHub could not read this file").replace(/\s+/g," ").slice(0,160));
 const source=String(result.raw||"");
 const totalBytes=enc.encode(source).byteLength;
 const lines=source.split(/\r\n|\n|\r/);
 if(lines.length&&lines[lines.length-1]===""&&/(?:\r\n|\n|\r)$/.test(source))lines.pop();
 const totalLines=source.length===0?0:lines.length;
 if(start>totalLines)throw new Error("start_line_out_of_range: file has "+totalLines+" lines; start_line must be between 1 and "+totalLines);
 const boundedEnd=Math.min(end,totalLines);
 const actualEnd=Math.min(boundedEnd,start+maxLines-1),nextStart=actualEnd<boundedEnd?actualEnd+1:null;
 return{repository:repo,path:args.path,branch,start_line:start,end_line:actualEnd,total_lines:totalLines,total_bytes:totalBytes,truncated:nextStart!==null,next_start_line:nextStart,content:lines.slice(start-1,actualEnd).join("\n")};
}
const page=Math.min(100,Math.max(1,Number(args.per_page||30))),p=Math.max(1,Number(args.page||1)),id=k=>positiveId(args[k],k);
  const boundedPage=Number.isSafeInteger(Number(args.per_page))?Math.min(100,Math.max(1,Number(args.per_page))):30;
  const validArray=(value,max)=>Array.isArray(value)&&value.length>0&&value.length<=max;
  const rawFile=async(path,ref)=>{if(!validPath(path))throw new Error("invalid_file_path");const result=await gh(rp+"/contents/"+path.split("/").map(ep).join("/")+"?ref="+ep(ref),token,{headers:{Accept:"application/vnd.github.raw"}});if(!result.response.ok)throw new Error("file_read_failed_http_"+result.response.status);return String(result.raw||"");};

  if(name==="search_code_context"){
   const query=String(args.query||"").trim(),contextLines=args.context_lines===undefined?2:Number(args.context_lines);
   if(!query||query.length>256||/[\r\n]/.test(query))throw new Error("invalid_search_query");
   if(!Number.isSafeInteger(contextLines)||contextLines<0||contextLines>10)throw new Error("context_lines_must_be_0_to_10");
   const response=await gh(qp("/search/code",{q:query+" repo:"+repo,per_page:Math.min(30,boundedPage),page:p}),token,{headers:{Accept:"application/vnd.github.text-match+json"}});
   if(!response.response.ok)throw new Error("github_code_search_http_"+response.response.status);
   const defaultBranch=(await api("GET",rp)).default_branch;
   const items=[];
   for(const item of (response.data?.items||[]).slice(0,30)){
    const source=await rawFile(String(item.path||""),defaultBranch),lines=source.split(/\r\n|\n|\r/),hits=[];
    for(let index=0;index<lines.length;index++)if(lines[index].toLowerCase().includes(query.toLowerCase()))hits.push({line:index+1,context:lines.slice(Math.max(0,index-contextLines),Math.min(lines.length,index+contextLines+1)).map((text,offset)=>({line:Math.max(0,index-contextLines)+offset+1,text}))});
    if(hits.length)items.push({path:item.path,html_url:item.html_url,sha:item.sha,hits:hits.slice(0,50)});
   }
   return{repository:repo,query,context_lines:contextLines,count:items.length,items};
  }

  if(name==="list_file_commits"){
   if(!validPath(args.path))throw new Error("invalid_file_path");
   return await api("GET",qp(rp+"/commits",{path:args.path,sha:args.branch,per_page:boundedPage,page:p}));
  }

  if(name==="get_pr_diff"){
   const prNumber=id("pr_number"),result=await gh(rp+"/pulls/"+prNumber,token,{headers:{Accept:"application/vnd.github.diff"}});
   if(!result.response.ok)throw new Error("github_pr_diff_http_"+result.response.status);
   const diff=String(result.raw||""),limit=200000;
   return{repository:repo,pr_number:prNumber,diff:diff.slice(0,limit),total_chars:diff.length,truncated:diff.length>limit};
  }

  if(name==="get_check_status"){
   const ref=String(args.ref||"");
   if(!validRef(ref))throw new Error("invalid_check_ref");
   const [checks,status]=await Promise.all([
    api("GET",rp+"/commits/"+ep(ref)+"/check-runs?per_page=100"),
    api("GET",rp+"/commits/"+ep(ref)+"/status")
   ]);
   const checkRuns=(checks.check_runs||[]).map(run=>({name:run.name,status:run.status,conclusion:run.conclusion,details_url:run.details_url,started_at:run.started_at,completed_at:run.completed_at}));
   const states=(status.statuses||[]).map(item=>({context:item.context,state:item.state,target_url:item.target_url,description:item.description}));
   const conclusions=[...checkRuns.map(x=>x.conclusion||x.status),...states.map(x=>x.state)];
   const failed=conclusions.some(x=>["failure","failed","error","timed_out","action_required"].includes(String(x)));
   const pending=conclusions.some(x=>["queued","in_progress","pending","requested","waiting"].includes(String(x)));
   return{repository:repo,ref,overall:failed?"failure":pending?"pending":conclusions.length?"success":"no_checks",check_runs:checkRuns,statuses:states,total_count:checkRuns.length+states.length};
  }

  if(name==="batch_patch"){
   const branchName=String(args.branch||"");
   if(!validArray(args.patches,20))throw new Error("batch_patch_requires_1_to_20_patches");
   const paths=args.patches.map(patch=>patch?.path);
   if(paths.some(path=>!validPath(path))||new Set(paths).size!==paths.length)throw new Error("batch_patch_paths_invalid_or_duplicated");
   const branch=await writable(branchName),branchHead=gitSha(branch.commit?.sha,"branch_head_sha");
   const parent=await api("GET",rp+"/git/commits/"+branchHead),baseTree=gitSha(parent.tree?.sha,"parent_tree_sha");
   const snapshot=await api("GET",rp+"/git/trees/"+baseTree+"?recursive=1");
   if(snapshot.truncated===true)throw new Error("branch_tree_truncated");
   const updates=[];
   for(const patch of args.patches){
    const searches=Array.isArray(patch.search)?patch.search:[patch.search],replacements=Array.isArray(patch.replace)?patch.replace:[patch.replace];
    if(!validArray(searches,50)||searches.length!==replacements.length||searches.some(v=>typeof v!=="string"||!v)||replacements.some(v=>typeof v!=="string"))throw new Error("batch_patch_segments_invalid:"+patch.path);
    if(searches.some(v=>enc.encode(v).byteLength>1024*1024)||replacements.some(v=>enc.encode(v).byteLength>1024*1024))throw new Error("batch_patch_segment_too_large:"+patch.path);
    const entry=(snapshot.tree||[]).find(value=>value.path===patch.path);
    if(!entry||entry.type!=="blob")throw new Error("batch_patch_file_not_found:"+patch.path);
    const blob=await api("GET",rp+"/git/blobs/"+gitSha(entry.sha,"file_blob_sha"));
    if(blob.encoding!=="base64"||typeof blob.content!=="string")throw new Error("batch_patch_blob_unavailable:"+patch.path);
    let updated;
    try{updated=new TextDecoder("utf-8",{fatal:true}).decode(decodeWorkflowContent(blob.content));}catch{throw new Error("batch_patch_file_not_utf8:"+patch.path);}
    if(enc.encode(updated).byteLength>20*1024*1024)throw new Error("batch_patch_file_too_large:"+patch.path);
    for(let i=0;i<searches.length;i++){
     let count=0,pos=0;while((pos=updated.indexOf(searches[i],pos))!==-1){count++;pos+=searches[i].length;if(count>1)break;}
     if(count===0)throw new Error("batch_patch_search_not_found:"+patch.path+":"+i);
     if(count!==1)throw new Error("batch_patch_search_not_unique:"+patch.path+":"+i);
     const at=updated.indexOf(searches[i]);updated=updated.slice(0,at)+replacements[i]+updated.slice(at+searches[i].length);
    }
    if(enc.encode(updated).byteLength>20*1024*1024)throw new Error("batch_patch_result_too_large:"+patch.path);
    updates.push({path:patch.path,mode:entry.mode==="100755"?"100755":"100644",type:"blob",content:updated});
   }
   const treeEntries=[];
   for(const update of updates){const blob=await api("POST",rp+"/git/blobs",{content:update.content,encoding:"utf-8"});treeEntries.push({path:update.path,mode:update.mode,type:"blob",sha:gitSha(blob.sha,"created_blob_sha")});}
   const tree=await api("POST",rp+"/git/trees",{base_tree:baseTree,tree:treeEntries});
   const commit=await api("POST",rp+"/git/commits",{message:String(args.message||"batch_patch: "+paths.join(", ")).slice(0,500),tree:gitSha(tree.sha,"created_tree_sha"),parents:[branchHead]});
   const commitSha=gitSha(commit.sha,"created_commit_sha"),latest=await api("GET",bp(branchName));
   if(String(latest.commit?.sha||"")!==branchHead)throw new Error("branch_head_changed_before_batch_patch_ref_update");
   await api("PATCH",rp+"/git/refs/heads/"+branchName.split("/").map(ep).join("/"),{sha:commitSha,force:false});
   return{repository:repo,branch:branchName,changed_paths:paths,commit_sha:commitSha,parent_sha:branchHead,atomic:true,ref_updated_once:true,url:"https://github.com/"+repo+"/commit/"+commitSha};
  }

  if(name==="move_file"){
   const branchName=String(args.branch||""),from=String(args.from_path||""),to=String(args.to_path||"");
   if(!validPath(from)||!validPath(to)||from===to)throw new Error("invalid_move_file_paths");
   const branch=await writable(branchName),branchHead=gitSha(branch.commit?.sha,"branch_head_sha");
   const parent=await api("GET",rp+"/git/commits/"+branchHead),baseTree=gitSha(parent.tree?.sha,"parent_tree_sha");
   const snapshot=await api("GET",rp+"/git/trees/"+baseTree+"?recursive=1");
   if(snapshot.truncated===true)throw new Error("branch_tree_truncated");
   const source=(snapshot.tree||[]).find(item=>item.path===from);
   if(!source||source.type!=="blob")throw new Error("move_source_not_found");
   if((snapshot.tree||[]).some(item=>item.path===to))throw new Error("move_destination_already_exists");
   const tree=await api("POST",rp+"/git/trees",{base_tree:baseTree,tree:[
    {path:from,mode:source.mode||"100644",type:"blob",sha:null},
    {path:to,mode:source.mode==="100755"?"100755":"100644",type:"blob",sha:gitSha(source.sha,"source_blob_sha")}
   ]});
   const commit=await api("POST",rp+"/git/commits",{message:String(args.message||("move_file: "+from+" -> "+to)).slice(0,500),tree:gitSha(tree.sha,"created_tree_sha"),parents:[branchHead]});
   const commitSha=gitSha(commit.sha,"created_commit_sha"),latest=await api("GET",bp(branchName));
   if(String(latest.commit?.sha||"")!==branchHead)throw new Error("branch_head_changed_before_move_ref_update");
   await api("PATCH",rp+"/git/refs/heads/"+branchName.split("/").map(ep).join("/"),{sha:commitSha,force:false});
   return{repository:repo,branch:branchName,from_path:from,to_path:to,commit_sha:commitSha,parent_sha:branchHead,atomic:true,url:"https://github.com/"+repo+"/commit/"+commitSha};
  }

  if(name==="create_tag"){
   const tag=String(args.tag||"").replace(/^refs\/tags\//,""),target=gitSha(args.target_sha,"target_sha");
   if(!validRef(tag)||tag.includes(".."))throw new Error("invalid_tag_name");
   await api("GET",rp+"/commits/"+target);
   const existing=await gh(rp+"/git/ref/tags/"+tag.split("/").map(ep).join("/"),token);
   if(existing.response.ok)throw new Error("tag_already_exists");
   if(existing.response.status!==404)throw new Error("tag_lookup_failed_http_"+existing.response.status);
   const object=await api("POST",rp+"/git/tags",{tag,message:String(args.message||tag).slice(0,500),object:target,type:"commit"});
   const tagSha=gitSha(object.sha,"tag_sha");
   const ref=await api("POST",rp+"/git/refs",{ref:"refs/tags/"+tag,sha:tagSha});
   return{repository:repo,tag,tag_sha:tagSha,target_sha:target,ref:ref.ref,url:"https://github.com/"+repo+"/releases/tag/"+tag};
  }

  if(name==="create_release"){
   const tag=String(args.tag_name||"");
   if(!validRef(tag)||tag.includes(".."))throw new Error("invalid_release_tag");
   await api("GET",rp+"/git/ref/tags/"+tag.split("/").map(ep).join("/"));
   const release=await api("POST",rp+"/releases",{tag_name:tag,name:String(args.name||tag).slice(0,255),body:String(args.body||""),draft:args.draft===true,prerelease:args.prerelease===true,generate_release_notes:args.generate_release_notes===true,...(args.target_commitish?{target_commitish:String(args.target_commitish)}:{})});
   return{repository:repo,release_id:release.id,tag_name:release.tag_name,html_url:release.html_url,draft:release.draft===true,prerelease:release.prerelease===true};
  }

  if(name==="list_secret_names"){
   const result=await api("GET",qp(rp+"/actions/secrets",{per_page:boundedPage,page:p}));
   return{repository:repo,total_count:result.total_count||0,secrets:(result.secrets||[]).map(item=>({name:item.name,created_at:item.created_at,updated_at:item.updated_at})),values_returned:false};
  }

  if(name==="set_secret"){
   const secretName=String(args.secret_name||"");
   if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretName)||secretName.length>256)throw new Error("invalid_github_secret_name");
   if(typeof args.secret_value!=="string"||!args.secret_value.length||enc.encode(args.secret_value).byteLength>48*1024)throw new Error("invalid_github_secret_value");
   const publicKey=await api("GET",rp+"/actions/secrets/public-key");
   if(typeof publicKey?.key!=="string"||typeof publicKey?.key_id!=="string"||!publicKey.key_id)throw new Error("github_secret_public_key_unavailable");
   const encryptedValue=await sealSecret(args.secret_value,publicKey.key);
   if(typeof encryptedValue!=="string"||!encryptedValue||encryptedValue===args.secret_value)throw new Error("github_secret_encryption_failed");
   const result=await gh(rp+"/actions/secrets/"+ep(secretName),token,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({encrypted_value:encryptedValue,key_id:publicKey.key_id})});
   if(result.response.status!==201&&result.response.status!==204)throw new Error("github_secret_write_failed_http_"+result.response.status);
   return{repository:repo,secret_name:secretName,created:result.response.status===201,updated:result.response.status===204,encrypted:true,plaintext_returned:false};
  }

  if(name==="list_variable_names"){
   const result=await api("GET",qp(rp+"/actions/variables",{per_page:boundedPage,page:p}));
   return{repository:repo,total_count:result.total_count||0,variables:(result.variables||[]).map(item=>({name:item.name,created_at:item.created_at,updated_at:item.updated_at})),values_returned:false};
  }

  if(name==="set_variable"){
   const variableName=String(args.variable_name||"");
   if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variableName)||variableName.length>256)throw new Error("invalid_github_variable_name");
   if(typeof args.value!=="string"||enc.encode(args.value).byteLength>48*1024)throw new Error("invalid_github_variable_value");
   const itemPath=rp+"/actions/variables/"+ep(variableName),existing=await gh(itemPath,token);
   let result;
   if(existing.response.status===404)result=await api("POST",rp+"/actions/variables",{name:variableName,value:args.value});
   else if(existing.response.ok)result=await api("PATCH",itemPath,{name:variableName,value:args.value});
   else throw new Error("github_variable_lookup_failed_http_"+existing.response.status);
   return{repository:repo,variable_name:variableName,updated:existing.response.status!==404,value_returned:false};
  }

  if(name==="download_artifact"){
    const artifactId=id("artifact_id"),result=await api("GET",rp+"/actions/artifacts/"+artifactId);
    const artifact={id:result.id,name:result.name,size_in_bytes:result.size_in_bytes,expired:result.expired,created_at:result.created_at,expires_at:result.expires_at,workflow_run:result.workflow_run?{id:result.workflow_run.id,head_sha:result.workflow_run.head_sha}:null};
    if(args.page===undefined)return{repository:repo,artifact,download_url:result.archive_download_url||null,download_url_requires_github_authorization:true};
    if(result.expired)throw new Error("artifact_expired");
    const archiveSize=Number(result.size_in_bytes);
    if(!Number.isSafeInteger(archiveSize)||archiveSize<0||archiveSize>MAX_ARTIFACT_ARCHIVE_BYTES)throw new Error("artifact_archive_size_out_of_range");
    const page=Number(args.page),pageSize=Number(args.page_size||200);
    if(!Number.isInteger(page)||page<1||!Number.isInteger(pageSize)||pageSize<1||pageSize>2000)throw new Error("invalid_artifact_page");
    const archiveResponse=await fetch(API+rp+"/actions/artifacts/"+artifactId+"/zip",{headers:{Authorization:"Bearer "+token,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","User-Agent":"my-github-mcp"},redirect:"manual"});
    let archive=archiveResponse;
    if(archiveResponse.status>=300&&archiveResponse.status<400){
      const location=archiveResponse.headers.get("location");
      if(!location||!location.startsWith("https://"))throw new Error("artifact_archive_redirect_invalid");
      archive=await fetch(location,{redirect:"error"});
    }
    if(!archive.ok)throw new Error("artifact_archive_download_failed_http_"+archive.status);
    const archiveBytes=await archive.arrayBuffer();
    if(archiveBytes.byteLength>MAX_ARTIFACT_ARCHIVE_BYTES)throw new Error("artifact_archive_size_out_of_range");
    const files=await unzipTextEntries(archiveBytes);
    let manifestInfo=null;
    if(String(artifact.name||"").startsWith("workspace-exec-")) manifestInfo=await verifyWorkspaceLogManifest(files);
    const fileName=String(args.file||"");
    const logNames=Object.keys(files).filter(name=>/^command-\d+-(stdout|stderr)\.log$/.test(name)).sort((a,b)=>{
      const ai=Number(a.match(/^command-(\d+)-/)[1]),bi=Number(b.match(/^command-(\d+)-/)[1]);
      return ai-bi||a.localeCompare(b);
    });
    const selected=fileName?files[fileName]:logNames.map(name=>files[name]).join("\n");
    if(typeof selected!=="string")throw new Error("artifact_file_not_found");
    const lines=selected.split("\n"),totalPages=Math.max(1,Math.ceil(lines.length/pageSize)),start=(page-1)*pageSize;
    const selectedBytes=enc.encode(selected).byteLength;
    return{repository:repo,artifact,page,page_size:pageSize,total_lines:lines.length,total_pages:totalPages,has_next:page<totalPages,total_bytes:selectedBytes,file_manifest:manifestInfo?.files||[],manifest_total_bytes:manifestInfo?.total_bytes??null,manifest_sha256:manifestInfo?.manifest_sha256??null,content:lines.slice(start,start+pageSize).join("\n")};
  }
  if(name==="rerun_failed_jobs"){
   const runId=id("run_id"),result=await gh(rp+"/actions/runs/"+runId+"/rerun-failed-jobs",token,{method:"POST"});
   if(result.response.status!==201&&result.response.status!==200)throw new Error("github_rerun_failed_jobs_http_"+result.response.status);
   return{repository:repo,run_id:runId,requested:true,status:result.response.status};
  }
 function gitSha(value,key){const sha=String(value||"");if(!/^[0-9a-f]{40}$/i.test(sha))throw new Error("invalid_"+key);return sha.toLowerCase();}
 const gitRef=value=>{let ref=String(value||"").trim();if(ref.startsWith("refs/"))ref=ref.slice(5);if(!ref.includes("/"))ref="heads/"+ref;if(!validRef(ref)||ref.split("/").some(part=>!part||part==="."||part===".."))throw new Error("invalid_git_ref");return ref;};
 const gitBranch=value=>{let ref=String(value||"").trim();if(ref.startsWith("refs/heads/"))ref=ref.slice("refs/heads/".length);else if(ref.startsWith("heads/"))ref=ref.slice("heads/".length);else if(ref.startsWith("refs/")||ref.startsWith("tags/"))throw new Error("branch_ref_required");if(!validRef(ref)||ref.split("/").some(part=>!part||part==="."||part===".."))throw new Error("invalid_branch");if(["main","master"].includes(ref.toLowerCase()))throw new Error("protected_default_branch_update_forbidden");return ref;};
 if(name==="get_ref"){const ref=gitRef(args.ref);return await api("GET",rp+"/git/ref/"+ref.split("/").map(ep).join("/"));}
 if(name==="get_tree"){const sha=gitSha(args.tree_sha,"tree_sha");return await api("GET",rp+"/git/trees/"+sha+(args.recursive===true?"?recursive=1":""));}
 if(name==="create_blob"){
  const encoding=args.encoding||"utf-8";if(!["utf-8","base64"].includes(encoding))throw new Error("invalid_blob_encoding");
  const hasContent=typeof args.content==="string",hasChunks=Array.isArray(args.chunks);if(hasContent===hasChunks)throw new Error("blob_content_or_chunks_required");
  if(hasChunks&&(args.chunks.length<1||args.chunks.length>256||args.chunks.some(chunk=>typeof chunk!=="string")))throw new Error("invalid_blob_chunks");
  const content=hasContent?args.content:args.chunks.join("");const maxBytes=20*1024*1024;
  if(encoding==="base64"){if(!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content))throw new Error("invalid_blob_base64");const padding=content.endsWith("==")?2:content.endsWith("=")?1:0;if(content.length/4*3-padding>maxBytes)throw new Error("blob_content_too_large");}
  else if(enc.encode(content).byteLength>maxBytes)throw new Error("blob_content_too_large");
  return await api("POST",rp+"/git/blobs",{content,encoding});
 }
 if(name==="create_tree"){
  if(!Array.isArray(args.tree)||args.tree.length<1||args.tree.length>1000)throw new Error("invalid_tree_entries");
  const tree=args.tree.map(entry=>{if(!entry||typeof entry!=="object"||!validPath(entry.path))throw new Error("invalid_tree_path");const mode=String(entry.mode||""),type=String(entry.type||"");if(!["100644","100755","040000","160000","120000"].includes(mode)||!["blob","tree","commit"].includes(type))throw new Error("invalid_tree_mode_or_type");if((mode==="040000"&&type!=="tree")||(mode==="160000"&&type!=="commit")||(["100644","100755","120000"].includes(mode)&&type!=="blob"))throw new Error("tree_mode_type_mismatch");return{path:entry.path,mode,type,sha:gitSha(entry.sha,"tree_entry_sha")};});
  const body={tree};if(args.base_tree!==undefined&&args.base_tree!==null&&args.base_tree!=="")body.base_tree=gitSha(args.base_tree,"base_tree_sha");
  return await api("POST",rp+"/git/trees",body);
 }
 if(name==="create_commit"){
  const message=String(args.message||"");if(!message.trim()||message.length>5000)throw new Error("invalid_commit_message");
  if(!Array.isArray(args.parents)||args.parents.length<1||args.parents.length>20)throw new Error("invalid_commit_parents");
  const parents=args.parents.map(sha=>gitSha(sha,"parent_sha"));
  return await api("POST",rp+"/git/commits",{message,tree:gitSha(args.tree_sha,"tree_sha"),parents});
 }

 async function writable(b){if(!validRef(b)||["main","master"].includes(String(b).toLowerCase()))throw new Error("non_main_branch_required");const [x,repository]=await Promise.all([api("GET",bp(b)),api("GET",rp)]);if(b===repository.default_branch)throw new Error("default_branch_write_forbidden");if(x.protected===true)throw new Error("protected_branch_write_forbidden");const z=await gh(rp+"/branches/"+ep(b)+"/protection",token);if(z.response.status===200)throw new Error("protected_branch_write_forbidden");if(z.response.status!==404)throw new Error("branch_protection_check_failed_http_"+z.response.status);return x;}
 if(name==="update_file"){
  const branchName=String(args.branch||"");
  if(!validPath(args.path)||typeof args.content!=="string"||args.content.length>1000000)throw new Error("invalid_file_path_or_content");
  const branch=await writable(branchName),branchHead=gitSha(branch.commit?.sha,"branch_head_sha");
  if(context.expected_head_sha&&branchHead!==gitSha(context.expected_head_sha,"expected_head_sha"))throw new Error("branch_head_sha_mismatch");
  const filePath=rp+"/contents/"+args.path.split("/").map(ep).join("/");
  const existing=await gh(filePath+"?ref="+ep(branchName),token);
  if(!existing.response.ok&&existing.response.status!==404)throw new Error("file_lookup_failed_http_"+existing.response.status);
  const existingSha=existing.response.ok?gitSha(existing.data?.sha,"file_blob_sha"):"";
  if(existingSha!==String(context.expected_blob_sha||""))throw new Error("file_blob_sha_mismatch");
  const parent=await api("GET",rp+"/git/commits/"+branchHead),baseTree=gitSha(parent.tree?.sha,"parent_tree_sha");
  const snapshot=await api("GET",rp+"/git/trees/"+baseTree+"?recursive=1");
  if(snapshot.truncated===true)throw new Error("branch_tree_truncated");
  const entry=(snapshot.tree||[]).find(value=>value.path===args.path);
  if(entry&&entry.type!=="blob")throw new Error("file_path_not_blob");
  const createdBlob=await api("POST",rp+"/git/blobs",{content:args.content,encoding:"utf-8"});
  const blobSha=gitSha(createdBlob.sha,"created_blob_sha");
  const createdTree=await api("POST",rp+"/git/trees",{base_tree:baseTree,tree:[{path:args.path,mode:entry?.mode==="100755"?"100755":"100644",type:"blob",sha:blobSha}]});
  const treeSha=gitSha(createdTree.sha,"created_tree_sha");
  const message=String(args.message||("update_file: "+args.path)).slice(0,500);
  const createdCommit=await api("POST",rp+"/git/commits",{message,tree:treeSha,parents:[branchHead]});
  const commitSha=gitSha(createdCommit.sha,"created_commit_sha");
  const latest=await api("GET",bp(branchName));
  if(String(latest.commit?.sha||"")!==branchHead)throw new Error("branch_head_changed_before_update_ref");
  await api("PATCH",rp+"/git/refs/heads/"+branchName.split("/").map(ep).join("/"),{sha:commitSha,force:false});
  return{repository:repo,branch:branchName,path:args.path,commit_sha:commitSha,blob_sha:blobSha,previous_blob_sha:existingSha||null,parent_sha:branchHead,url:"https://github.com/"+repo+"/commit/"+commitSha};
 }
 if(name==="update_ref"){
  const branchName=gitBranch(args.ref),sha=gitSha(args.sha,"commit_sha");
  if(args.expected_sha!==undefined&&args.expected_sha!==null)gitSha(args.expected_sha,"expected_sha");
  const currentBranch=await writable(branchName),currentSha=String(currentBranch.commit?.sha||"");
  if(args.expected_sha&&currentSha!==String(args.expected_sha).toLowerCase())throw new Error("branch_head_sha_mismatch");
  return await api("PATCH",rp+"/git/refs/heads/"+branchName.split("/").map(ep).join("/"),{sha,force:args.force===true});
 }

 if(name==="patch_file"){
  const branchName=String(args.branch||"");
  if(!validPath(args.path))throw new Error("invalid_file_path");
  const searches=Array.isArray(args.search)?args.search:[args.search],replacements=Array.isArray(args.replace)?args.replace:[args.replace];
  if(!searches.length||searches.length>50||searches.length!==replacements.length||searches.some(v=>typeof v!=="string"||!v)||replacements.some(v=>typeof v!=="string"))throw new Error("invalid_patch_segments");
  if(searches.some(v=>enc.encode(v).byteLength>1024*1024)||replacements.some(v=>enc.encode(v).byteLength>1024*1024))throw new Error("patch_segment_too_large");
  if(["main","master"].includes(branchName.replace(/^refs\/heads\//,"").toLowerCase()))throw new Error("protected_default_branch_update_forbidden");
  const branch=await writable(branchName),branchHead=String(branch.commit?.sha||"");
  if(!/^[0-9a-f]{40}$/i.test(branchHead))throw new Error("branch_head_sha_unavailable");
  const file=await api("GET",rp+"/contents/"+args.path.split("/").map(ep).join("/")+"?ref="+ep(branchName));
  const blobSha=gitSha(file.sha,"file_blob_sha"),blob=await api("GET",rp+"/git/blobs/"+blobSha);
  if(blob.encoding!=="base64"||typeof blob.content!=="string")throw new Error("file_blob_base64_unavailable");
  let updated;
  try{updated=new TextDecoder("utf-8",{fatal:true}).decode(decodeWorkflowContent(blob.content));}catch{throw new Error("file_blob_not_valid_utf8");}
  const bytesBefore=enc.encode(updated).byteLength;if(bytesBefore>20*1024*1024)throw new Error("patch_file_too_large");
  for(let i=0;i<searches.length;i++){const needle=searches[i];let count=0,pos=0;while((pos=updated.indexOf(needle,pos))!==-1){count++;pos+=needle.length;if(count>1)break;}if(count===0)throw new Error("patch_search_not_found:"+i);if(count!==1)throw new Error("patch_search_not_unique:"+i);const at=updated.indexOf(needle);updated=updated.slice(0,at)+replacements[i]+updated.slice(at+needle.length);}
  const bytesAfter=enc.encode(updated).byteLength;if(bytesAfter>20*1024*1024)throw new Error("patched_file_too_large");
  const parent=await api("GET",rp+"/git/commits/"+branchHead),baseTree=gitSha(parent.tree?.sha,"parent_tree_sha");
  const snapshot=await api("GET",rp+"/git/trees/"+baseTree+"?recursive=1");if(snapshot.truncated===true)throw new Error("branch_tree_truncated");
  const entry=(snapshot.tree||[]).find(v=>v.path===args.path);if(!entry||entry.type!=="blob")throw new Error("file_path_not_found_in_branch_tree");
  const createdBlob=await api("POST",rp+"/git/blobs",{content:updated,encoding:"utf-8"}),newBlobSha=gitSha(createdBlob.sha,"created_blob_sha");
  const createdTree=await api("POST",rp+"/git/trees",{base_tree:baseTree,tree:[{path:args.path,mode:entry.mode==="100755"?"100755":"100644",type:"blob",sha:newBlobSha}]});
  const treeSha=gitSha(createdTree.sha,"created_tree_sha"),message=String(args.message||("patch_file: "+args.path)).slice(0,500);
  const createdCommit=await api("POST",rp+"/git/commits",{message,tree:treeSha,parents:[branchHead]}),commitSha=gitSha(createdCommit.sha,"created_commit_sha");
  const latest=await api("GET",bp(branchName));if(String(latest.commit?.sha||"")!==branchHead)throw new Error("branch_head_changed_before_patch_ref_update");
  await api("PATCH",rp+"/git/refs/heads/"+branchName.split("/").map(ep).join("/"),{sha:commitSha,force:false});
  return{repository:repo,branch:branchName,path:args.path,commit_sha:commitSha,blob_sha:newBlobSha,previous_blob_sha:blobSha,parent_sha:branchHead,searches_applied:searches.length,bytes_before:bytesBefore,bytes_after:bytesAfter,url:"https://github.com/"+repo+"/commit/"+commitSha};
 }

 let path="",method="GET",body;
 if(name==="get_token_permissions"){const[u,r,rr]=await Promise.all([gh("/user",token),gh("/rate_limit",token),gh("/repos/"+repo,token)]);for(const[k,x]of [["user",u],["rate_limit",r],["repository",rr]])if(!x.response.ok)throw new Error(k+"_probe_http_"+x.response.status+":"+String(x.data?.message||x.raw||"").slice(0,160));const a=u.data||{},b=rr.data||{},tokenScopes=u.response.headers.get("x-oauth-scopes"),acceptedScopes=u.response.headers.get("x-accepted-oauth-scopes");return{identity:{login:a.login||null,id:a.id||null,type:a.type||null,html_url:a.html_url||null},token_scopes:tokenScopes,accepted_scopes:acceptedScopes,token_scope_visibility:tokenScopes===null?"header_absent":tokenScopes.trim()?"header_present":"header_empty",repository:{full_name:b.full_name||repo,permissions:b.permissions||null,permissions_semantics:"repository_role_not_token_scopes",private:b.private===true,default_branch:b.default_branch||null},write_permission_verification:"not_individually_verified_by_read_only_probe",token_scope_note:"GitHub may not expose fine-grained token permissions through OAuth scope headers; absent or empty headers do not mean no access.",rate_limit:r.data?.resources||r.data,token_value_returned:false};}
 if(name==="get_rate_limit")return await api("GET","/rate_limit");
 if(name==="list_repos")path=env?.MCP_DEFAULT_OWNER?qp("/users/"+ep(env.MCP_DEFAULT_OWNER)+"/repos",{type:"owner",sort:args.sort||"updated",direction:args.direction||"desc",per_page:page,page:p}):qp("/user/repos",{affiliation:"owner,collaborator",sort:args.sort||"updated",direction:args.direction||"desc",per_page:page,page:p});
 else if(name==="search_repos"){if(!args.query?.trim())throw new Error("search_query_required");path=qp("/search/repositories",{q:env?.MCP_DEFAULT_OWNER?args.query.trim()+" user:"+env.MCP_DEFAULT_OWNER:args.query.trim(),sort:args.sort,order:args.order,per_page:page,page:p});}
 else if(name==="search_code"){if(!args.query?.trim())throw new Error("search_query_required");const r=(args.repo||configuredDefaultRepo(env));if(!validOwnedRepo(r))throw new Error("repository_not_allowlisted");path=qp("/search/code",{q:args.query.trim()+" repo:"+r,per_page:page,page:p});}
 else if(name==="get_repo")path=rp;
 else if(name==="list_branches")path=qp(rp+"/branches",{per_page:page,page:p});
 else if(name==="get_branch"){if(!validRef(args.branch))throw new Error("invalid_branch");path=bp(args.branch);}
 else if(name==="create_branch"){const b=String(args.branch||""),base=String(args.base_ref||"main");if(!validRef(b)||["main","master"].includes(b.toLowerCase())||!validRef(base))throw new Error("invalid_branch_or_base_ref");const x=/^[0-9a-f]{40}$/i.test(base)?await api("GET",rp+"/commits/"+ep(base)):await api("GET",bp(base));const sha=x.sha||x.commit?.sha;if(!/^[0-9a-f]{40}$/.test(String(sha||"")))throw new Error("base_commit_sha_unavailable");const y=await api("POST",rp+"/git/refs",{ref:"refs/heads/"+b,sha});return{ref:y.ref,branch:b,head_sha:y.object?.sha||sha,id:y.object?.sha||sha,url:"https://github.com/"+repo+"/tree/"+b};}
 else if(name==="delete_branch"){const b=String(args.branch||"");if(!validRef(b))throw new Error("invalid_branch");if(["main","master"].includes(b.toLowerCase()))throw new Error("protected_default_branch_delete_forbidden");const [x,repository]=await Promise.all([api("GET",bp(b)),api("GET",rp)]);if(b===repository.default_branch)throw new Error("protected_default_branch_delete_forbidden");const sha=String(x.commit?.sha||"");if(!/^[0-9a-f]{40}$/.test(sha))throw new Error("branch_head_sha_unavailable");if(x.protected===true)throw new Error("protected_branch_delete_forbidden");const z=await gh(rp+"/branches/"+ep(b)+"/protection",token);if(z.response.status===200)throw new Error("protected_branch_delete_forbidden");if(z.response.status!==404)throw new Error("branch_protection_check_failed_http_"+z.response.status);const d=await gh(rp+"/git/refs/heads/"+b.split("/").map(ep).join("/"),token,{method:"DELETE"});if(d.response.status!==204)throw new Error("github_api_http_"+d.response.status+":"+String(d.data?.message||d.raw||"delete_failed").slice(0,160));const after=await gh(bp(b),token);if(after.response.status!==404){if(after.response.ok)throw new Error("branch_delete_verification_failed:branch_still_exists");throw new Error("branch_delete_verification_failed_http_"+after.response.status);}return{repository:repo,branch:b,deleted:true,head_sha_before:sha,verified_absent:true,url:"https://github.com/"+repo+"/tree/"+b};}
 else if(name==="list_commits")path=qp(rp+"/commits",{sha:args.branch,path:args.path,author:args.author,since:args.since,until:args.until,per_page:page,page:p});
 else if(name==="get_commit"){if(!validRef(args.ref))throw new Error("invalid_commit_ref");path=rp+"/commits/"+ep(args.ref);}
 else if(name==="compare_commits"){if(!validRef(args.base)||!validRef(args.head))throw new Error("invalid_compare_refs");path=rp+"/compare/"+ep(args.base)+"..."+ep(args.head);}
 else if(name==="create_file"){if(!validPath(args.path)||typeof args.content!=="string"||args.content.length>1000000)throw new Error("invalid_file_path_or_content");const b=String(args.branch||"");await writable(b);const file=rp+"/contents/"+args.path.split("/").map(ep).join("/"),old=await gh(file+"?ref="+ep(b),token);if(old.response.ok)throw new Error("file_already_exists");if(old.response.status!==404)throw new Error("file_lookup_failed_http_"+old.response.status);const x=await api("PUT",file,{message:String(args.message||"Create file via my-github-mcp").slice(0,500),content:encodeB64(enc.encode(args.content)),branch:b});return{content:x.content,commit:x.commit,id:x.commit?.sha,url:x.content?.html_url};}
 else if(name==="delete_file"){if(!validPath(args.path))throw new Error("invalid_file_path");const b=String(args.branch||"");await writable(b);const file=rp+"/contents/"+args.path.split("/").map(ep).join("/"),old=await api("GET",file+"?ref="+ep(b));if(!/^[0-9a-f]{40}$/.test(String(old.sha||"")))throw new Error("file_blob_sha_unavailable");const x=await api("DELETE",file,{message:String(args.message||"Delete file via my-github-mcp").slice(0,500),sha:old.sha,branch:b});return{commit:x.commit,id:x.commit?.sha,url:"https://github.com/"+repo+"/blob/"+b+"/"+args.path};}
 else if(name==="list_directory"){const d=String(args.path||"");if(d&&!validPath(d))throw new Error("invalid_directory_path");path=qp(rp+"/contents"+(d?"/"+d.split("/").map(ep).join("/"):""),{ref:args.branch||"main"});}
 else if(name==="list_prs")path=qp(rp+"/pulls",{state:args.state||"open",head:args.head,base:args.base,sort:args.sort,direction:args.direction,per_page:page,page:p});
 else if(name==="get_pr")path=rp+"/pulls/"+id("pr_number");
 else if(name==="create_pr"){method="POST";path=rp+"/pulls";body={title:args.title,head:args.head,base:args.base,body:args.body,draft:args.draft,maintainer_can_modify:args.maintainer_can_modify};}
 else if(name==="update_pr"||name==="close_pr"){method="PATCH";path=rp+"/pulls/"+id("pr_number");body={};for(const k of ["title","body","state","base","maintainer_can_modify"])if(args[k]!==undefined)body[k]=args[k];if(name==="close_pr")body.state="closed";if(!Object.keys(body).length)throw new Error("pull_request_update_fields_required");}
 else if(name==="merge_pr"){method="PUT";path=rp+"/pulls/"+id("pr_number")+"/merge";body={};for(const k of ["sha","merge_method","commit_title","commit_message"])if(args[k]!==undefined)body[k]=args[k];}
 else if(name==="list_pr_files")path=qp(rp+"/pulls/"+id("pr_number")+"/files",{per_page:page,page:p});
 else if(name==="list_pr_reviews")path=qp(rp+"/pulls/"+id("pr_number")+"/reviews",{per_page:page,page:p});
 else if(name==="create_pr_review"){method="POST";path=rp+"/pulls/"+id("pr_number")+"/reviews";body={event:args.event,body:args.body,comments:args.comments,commit_id:args.commit_id};}
 else if(name==="add_pr_comment"||name==="add_issue_comment"){method="POST";path=rp+"/issues/"+id(name==="add_pr_comment"?"pr_number":"issue_number")+"/comments";body={body:args.comment};}
 else if(name==="list_issues"){path=qp(rp+"/issues",{state:args.state||"open",labels:args.labels,assignee:args.assignee,creator:args.creator,mentioned:args.mentioned,sort:args.sort,direction:args.direction,since:args.since,per_page:page,page:p});const x=await api("GET",path);return Array.isArray(x)?x.filter(v=>!v.pull_request):x;}
 else if(name==="get_issue")path=rp+"/issues/"+id("issue_number");
 else if(name==="create_issue"){method="POST";path=rp+"/issues";body={title:args.title,body:args.body,assignees:args.assignees,labels:args.labels,milestone:args.milestone};}
 else if(name==="update_issue"||name==="close_issue"){method="PATCH";path=rp+"/issues/"+id("issue_number");body={};for(const k of ["title","body","state","assignees","labels","milestone"])if(args[k]!==undefined)body[k]=args[k];if(name==="close_issue")body.state="closed";if(!Object.keys(body).length)throw new Error("issue_update_fields_required");}
 else if(name==="list_workflows")path=qp(rp+"/actions/workflows",{per_page:page,page:p});
 else if(name==="list_runs")path=qp(rp+"/actions/runs",{actor:args.actor,branch:args.branch,event:args.event,status:args.status,created:args.created,head_sha:args.head_sha,per_page:page,page:p});
 else if(name==="get_run")path=rp+"/actions/runs/"+id("run_id");
 else if(name==="list_run_jobs")path=qp(rp+"/actions/runs/"+id("run_id")+"/jobs",{filter:args.filter||"latest",per_page:page,page:p});
 else if(name==="get_job_logs"){const j=id("job_id"),r=await fetch(API+rp+"/actions/jobs/"+j+"/logs",{headers:{Authorization:"Bearer "+token,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","User-Agent":"my-github-mcp"}});if(!r.ok)throw new Error("github_api_http_"+r.status+":job_logs_download_failed");return{job_id:j,logs:(await r.text()).slice(-100000),url:"https://github.com/"+repo+"/actions/runs"};}
 else if(name==="cancel_run"){method="POST";path=rp+"/actions/runs/"+id("run_id")+"/cancel";}
 else if(name==="rerun_run"){method="POST";path=rp+"/actions/runs/"+id("run_id")+"/rerun";}
 else if(name==="list_releases")path=qp(rp+"/releases",{per_page:page,page:p});
 else if(name==="get_release")path=args.tag?rp+"/releases/tags/"+ep(args.tag):rp+"/releases/"+id("release_id");
 else if(name==="list_tags")path=qp(rp+"/tags",{per_page:page,page:p});
 else throw new Error("tool_not_allowlisted");
 return await api(method,path,body);
}

async function callTool(name, args, context, env) {
  const token = context && context.installation_token;
  if (name === "direct_main_write") {
    const repo = String(args.repo || "");
    const grant = await authorizeDirectMainWrite({ repo, credential: args.approval_credential, env });
    if (!repoAllowed(env, repo) || repo !== configuredDefaultRepo(env)) throw new Error("repository_not_allowlisted");
    const result = await writeMainWithRecovery({
      repo, expectedSha: args.expected_sha, actor: "approval:" + grant.grantId, changes: args.changes,
      github: {
        getRef: async (r, ref) => {
          const value = await gh("/repos/" + r + "/git/ref/" + ref, token);
          if (!value.response.ok) throw new Error("main_ref_read_failed_http_" + value.response.status);
          return { sha: value.data?.object?.sha };
        },
        getCommit: async (r, sha) => {
          const value = await gh("/repos/" + r + "/git/commits/" + sha, token);
          if (!value.response.ok) throw new Error("main_commit_read_failed_http_" + value.response.status);
          return { tree: { sha: value.data?.tree?.sha } };
        },
        createBlob: async (r, content) => {
          const value = await gh("/repos/" + r + "/git/blobs", token, { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({content,encoding:"utf-8"}) });
          if (!value.response.ok) throw new Error("blob_create_failed_http_" + value.response.status);
          return value.data;
        },
        createTree: async (r, base, entries) => {
          const value = await gh("/repos/" + r + "/git/trees", token, { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({base_tree:base,tree:entries}) });
          if (!value.response.ok) throw new Error("tree_create_failed_http_" + value.response.status);
          return value.data;
        },
        createCommit: async (r, message, tree, parents) => {
          const value = await gh("/repos/" + r + "/git/commits", token, { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({message,tree,parents}) });
          if (!value.response.ok) throw new Error("commit_create_failed_http_" + value.response.status);
          return value.data;
        },
        updateRef: async (r, ref, sha, expected) => {
          const value = await gh("/repos/" + r + "/git/refs/" + ref, token, { method:"PATCH", headers:{"Content-Type":"application/json"}, body:JSON.stringify({sha,force:false}) });
          if (!value.response.ok) throw new Error(value.response.status === 422 ? "main_sha_conflict" : "main_ref_update_failed_http_" + value.response.status);
          return value.data;
        }
      },
      smoke: selectDirectMainWriteSmoke({ smoke_failure_injection: args.smoke_failure_injection }, env, async commitSha => {
        const [ref, commit] = await Promise.all([
          gh("/repos/" + repo + "/git/ref/heads/main", token),
          gh("/repos/" + repo + "/git/commits/" + commitSha, token)
        ]);
        if (!ref.response.ok || !commit.response.ok ||
            ref.data?.object?.sha !== commitSha ||
            !/^[0-9a-f]{40}$/.test(String(commit.data?.tree?.sha || ""))) {
          return { ok:false, reason:"post_write_integrity_smoke_failed" };
        }
        return { ok:true, main_sha:commitSha, tree_sha:commit.data.tree.sha };
      }),
    });
    return { content:[{type:"text",text:JSON.stringify(result)}] };
  }
  if (BLOB_UPLOAD_TOOL_NAMES.has(name)) {
    const repo = String(args.repo || "");
    requireAllowedRepo(env, repo, context);
    const owner = blobUploadOwner(context, repo);
    if (name === "blob_upload_start") {
      const uploadId = "blob-upload-" + crypto.randomUUID();
      const result = await blobUploadSessionCall(env, uploadId, { action: "start", owner, repo, total_size: args.total_size, purpose: args.purpose, encoding: args.encoding || "utf-8" });
      return { content: [{ type: "text", text: JSON.stringify({ upload_id: uploadId, repository: repo, total_size: result.total_size, max_chunk_size: result.max_chunk_size, expires_at: result.expires_at }) }] };
    }
    const uploadId = String(args.upload_id || "");
    if (name === "blob_upload_append") {
      const result = await blobUploadSessionCall(env, uploadId, { action: "append", owner, sequence: args.sequence, chunk: args.chunk });
      return { content: [{ type: "text", text: JSON.stringify({ upload_id: uploadId, sequence: result.sequence, received_size: result.received_size, total_size: result.total_size }) }] };
    }
    const prepared = await blobUploadSessionCall(env, uploadId, { action: "prepare_finalize", owner });
    if (prepared.idempotent) return { content: [{ type: "text", text: JSON.stringify({ upload_id: uploadId, sha: prepared.finalized_sha, size_bytes: prepared.size, idempotent: true }) }] };
    // prepareFinalize claimed the session (open -> finalizing) and issued a
    // one-time token. Any failure below must roll the session back to open
    // with that token so the upload can be appended to / finalized again;
    // if this worker dies first, the token lease expiry reclaims it.
    try {
      // The signed context already binds {user, task, repo} and the main
      // Worker validated the user's GitHub App installation before signing.
      // Creating the blob object itself uses this server's gateway token —
      // the same credential branch creation / dispatch already use — because
      // the installation token may be contents:read-only (production
      // 2026-12-28: finalize create-blob 403 while branch creation worked).
      const blobToken = typeof env?.GATEWAY_GITHUB_TOKEN === "string" && env.GATEWAY_GITHUB_TOKEN.trim() ? env.GATEWAY_GITHUB_TOKEN : token;
      const blobResponse = await gh("/repos/" + repo + "/git/blobs", blobToken, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: prepared.content_b64, encoding: "base64" }) });
      if (!blobResponse.response.ok || !/^[0-9a-f]{40}$/.test(String(blobResponse.data?.sha || ""))) {
        const detail = String(blobResponse.data?.message || "").replace(/[^A-Za-z0-9._ -]/g, "").trim().slice(0, 80);
        throw new Error("github_blob_create_failed_http_" + blobResponse.response.status + (detail ? ":" + detail : ""));
      }
      const sha = String(blobResponse.data.sha);
      if (prepared.expected_sha && sha !== prepared.expected_sha) throw new Error("upload_blob_sha_mismatch");
      const finalized = await blobUploadSessionCall(env, uploadId, { action: "finalize", owner, sha, finalize_token: prepared.finalize_token });
      return { content: [{ type: "text", text: JSON.stringify({ upload_id: uploadId, sha, size_bytes: finalized.size, idempotent: finalized.idempotent === true }) }] };
    } catch (error) {
      await blobUploadSessionCall(env, uploadId, { action: "rollback_finalize", owner, finalize_token: prepared.finalize_token }).catch(() => {});
      throw error;
    }
  }
  if (name === "get_branch_protection") {
    if (context.operation !== "get_branch_protection" || !repoAllowed(env, context.repo, context) || args.repo !== context.repo ||
        (context.direct_bearer !== true && context.internal_tool !== "get_branch_protection")) {
      throw new Error("internal_branch_protection_read_only_context_required");
    }
    if (!validRef(args.branch) || args.branch !== context.branch) throw new Error("branch_outside_signed_context");
    const result = await fetchBranchProtection(token, context.repo, args.branch);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
  if (name === "dispatch_workflow") {
    const result = await dispatchThroughRelay(env, context, args.target_workflow, args.target_ref, args.target_inputs);
    return { content: [
      { type: "text", text: JSON.stringify({ accepted: result.accepted, repository: result.repository, workflow: result.workflow, dispatch_ref: result.dispatch_ref, target_ref: result.target_ref, run_id: result.run_id, run_url: result.run_url, relay_run_id: result.relay_run_id, target_run_id: result.target_run_id, target_run_url: result.target_run_url, target_run_pending: result.target_run_pending, status: result.status, conclusion: result.conclusion, commit_sha: result.commit_sha, head_sha: result.head_sha, jobs: result.jobs || [], jobs_available: result.jobs_available, evidence_valid: result.evidence_valid, evidence_error: result.evidence_error }) },
      ...(result.artifact_log ? [{ type: "text", text: "Run logs (tail):\n" + result.artifact_log }] : [])
    ] };
  }
  if (name === "get_task_status") {
    const taskId = String(args.task_id || "").trim();
    if (!/^task-[A-Za-z0-9][A-Za-z0-9._:-]{7,100}$/.test(taskId)) throw new Error("invalid_task_id");
    // Only a signed gateway context may read task status: it binds the
    // requesting user, repository and caller task. Anything outside that
    // scope is indistinguishable from a missing task.
    if (!context || context.direct_bearer === true || typeof context.user !== "string" || !context.user ||
        typeof context.repo !== "string" || !context.repo || typeof context.task_id !== "string" || !context.task_id ||
        (args.repo && args.repo !== context.repo)) {
      throw new Error("task_not_found");
    }
    if (!env || !env.MCP_DISPATCH_TOKEN) throw new Error("task_status_service_auth_unavailable");
    if (!env || !env.GATEWAY || typeof env.GATEWAY.fetch !== "function") {
      throw new Error("task_status_gateway_binding_unavailable");
    }
    const now = Math.floor(Date.now() / 1000);
    const serviceContext = {
      iss: "my-github-mcp", aud: "mcp-task-status", scope: "task.status.read",
      method: "POST", path: "/api/internal/mcp/task-status",
      iat: now, exp: now + 60, user: context.user, repo: context.repo, task_id: taskId,
      caller_task_id: context.task_id,
      nonce: crypto.randomUUID()
    };
    const payload = encodeB64url(enc.encode(JSON.stringify(serviceContext)));
    const key = await crypto.subtle.importKey("raw", enc.encode(env.MCP_DISPATCH_TOKEN),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = encodeB64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload))));
    const gatewayRequest = new Request(GATEWAY_TASK_STATUS_INTERNAL_URL, {
      method: "POST", redirect: "error", cache: "no-store",
      headers: {
        Authorization: "Bearer " + env.MCP_DISPATCH_TOKEN,
        "X-Openmanus-Context": payload,
        "X-Openmanus-Signature": signature,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({ task_id: taskId })
    });
    const response = await env.GATEWAY.fetch(gatewayRequest);
    const raw = await response.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch {}
    if (!response.ok || !data || data.ok !== true) {
      if (response.status === 404 || data?.code === "task_not_found") throw new Error("task_not_found");
      throw new Error(String(data && data.code || "task_status_read_failed_http_" + response.status).slice(0, 120));
    }
    return { content: [{ type: "text", text: JSON.stringify(data) }] };
  }
  if (name === "get_file") {
    if (args.repo !== context.repo || !repoAllowed(env, context.repo, context) || !validPath(args.path)) throw new Error("repository_or_path_not_allowed");
    const branch = args.branch || context.branch || "main";
    if (!validRef(branch)) throw new Error("invalid_branch");
    if (context.branch && branch !== context.branch && branch !== (context.base_ref || "main")) throw new Error("branch_outside_task_scope");
    if (!context.allowed_paths.length || (!context.allowed_paths.includes("*") && !context.allowed_paths.includes(args.path))) throw new Error("path_outside_task_manifest");
    const path = "/repos/" + context.repo + "/contents/" + args.path.split("/").map(encodeURIComponent).join("/") + "?ref=" + encodeURIComponent(branch);
    const response = await fetch(API + path, {
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github.raw",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "my-github-mcp"
      },
      redirect: "manual"
    });
    if (response.status >= 300 && response.status < 400) throw new Error("github_read_redirect_rejected_http_" + response.status);
    if (!response.ok) throw new Error("github_read_failed_http_" + response.status);
    const content = await response.text();
    return { content: [{ type: "text", text: content }] };
  }
  if (name === "update_file") {
    if (context.direct_bearer === true) {
      return { content: [{ type: "text", text: JSON.stringify(await genericGitHubTool("update_file", args, context, env)) }] };
    }
    if (args.repo !== context.repo || !repoAllowed(env, context.repo, context) || !validPath(args.path) || typeof args.content !== "string" || args.content.length > 1000000) {
      throw new Error("repository_path_or_content_invalid");
    }
    if (!context.task_id || !context.branch || (context.direct_bearer === true && context.branch === "main") || !context.expected_head_sha || !/^[0-9a-f]{40}$/.test(context.expected_head_sha) ||
        (!context.allowed_paths.includes("*") && !context.allowed_paths.includes(args.path)) || (args.branch && args.branch !== context.branch)) {
      throw new Error("task_manifest_or_expected_sha_missing");
    }
    if (context.expected_blob_sha && !/^[0-9a-f]{40}$/.test(context.expected_blob_sha)) throw new Error("expected_blob_sha_invalid");
    const contentBytes = enc.encode(args.content);
    const targetInputs = {
      operation: "update_file",
      task_id: context.task_id,
      repo: context.repo,
      branch: context.branch,
      base_ref: context.base_ref || "main",
      path: args.path,
      content_b64: encodeB64(contentBytes),
      message: typeof args.message === "string" && args.message.trim() ? args.message.slice(0, 500) : "Workbench MCP update",
      expected_head_sha: context.expected_head_sha,
      expected_blob_sha: context.expected_blob_sha || "",
      allowed_paths_json: JSON.stringify(context.allowed_paths)
    };
    const result = await dispatchThroughRelay(env, context, "workbench-github-write.yml", "main", targetInputs);
    if (result.status === "completed" && result.conclusion === "success" && result.commit_sha && result.evidence_valid === true) {
      return { content: [
        { type: "text", text: "Update committed: " + result.commit_sha },
        { type: "text", text: "Run logs (tail):\\n" + result.artifact_log },
        { type: "text", text: "Run evidence: " + JSON.stringify({ relay_run_id: result.relay_run_id, target_run_id: result.target_run_id, head_sha: result.head_sha, commit_sha: result.commit_sha, jobs_available: result.jobs_available, jobs: result.jobs || [], relay_jobs_available: result.relay_jobs_available, relay_jobs: result.relay_jobs || [] }) }
      ] };
    }
    if (result.status === "completed" && result.conclusion && result.conclusion !== "success") {
      return { content: [{ type: "text", text: "Update failed: " + String(result.conclusion) + " (Relay Run " + String(result.run_id || "pending") + "; target Run " + String(result.target_run_id || "not-created") + ")" }, { type: "text", text: "Run evidence: " + JSON.stringify({ relay_run_id: result.relay_run_id, target_run_id: result.target_run_id, relay_jobs: result.relay_jobs || [], relay_jobs_available: result.relay_jobs_available }) }] };
    }
    return { content: [{ type: "text", text: "Update pending: " + result.request_id + (result.evidence_error ? " (evidence incomplete: " + result.evidence_error + ")" : "") + " (Relay Run " + String(result.run_id || "pending") + "; target Run " + String(result.target_run_id || "pending") + ")" }, { type: "text", text: "Run evidence: " + JSON.stringify({ relay_run_id: result.relay_run_id, target_run_id: result.target_run_id, head_sha: result.head_sha, commit_sha: result.commit_sha, jobs_available: result.jobs_available, jobs: result.jobs || [], jobs_error: result.jobs_error || "", evidence_error: result.evidence_error || "" }) }, ...(result.artifact_log ? [{ type: "text", text: "Run logs (tail):\\n" + result.artifact_log }] : [])] };
  }
  if(OPERATIONAL_TOOL_NAMES.has(name)){const dispatch=(workflow,ref,inputs)=>dispatchThroughRelay(env,context,workflow,ref,inputs);return { content: [{ type: "text", text: JSON.stringify(await handleOperationalTool(name,args,context,env,dispatch)) }] };}
  if(GENERIC_TOOL_NAMES.has(name)){if(context?.direct_bearer!==true)throw new Error("direct_gateway_github_token_context_required");if(name==="get_file_range"){const data=await genericGitHubTool(name,args,context,env);return{content:[{type:"text",text:JSON.stringify(data)}],structuredContent:data};}return{content:[{type:"text",text:JSON.stringify(await genericGitHubTool(name,args,context,env))}]};}
  throw new Error("tool_not_allowlisted");
}
export const TOOLS = [
{name:"direct_main_write",description:"Risk: write. Apply an atomic multi-file Git tree commit to main using expected SHA and structured commit-message audit. Requires a server-validated approval credential scoped to repository, operation and expiry; never requires application signature context. Smoke recovery is fail-closed.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},expected_sha:{type:"string",pattern:"^[0-9a-f]{40}$"},approval_credential:{type:"string",minLength:32,maxLength:256},smoke_failure_injection:{type:"boolean"},changes:{type:"array",minItems:1,maxItems:100,items:{type:"object",properties:{path:{type:"string"},operation:{type:"string",enum:["upsert","delete"]},content:{type:"string"}},required:["path","operation"],additionalProperties:false}}},required:["repo","expected_sha","approval_credential","changes"],additionalProperties:false}},...OPERATIONAL_TOOLS,
{name:"dispatch_workflow",description:"Risk: write. Dispatch an allowlisted workflow (workspace-runner.yml, git-ops-runner.yml, ci.yml) from main via the controlled Relay in an allowlisted repository.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},target_workflow:{type:"string",pattern:"^[A-Za-z0-9._-]+\\.ya?ml$"},target_ref:{type:"string",enum:["main"]},target_inputs:{type:"object"},request_id:{type:"string",pattern:"^mcp-[0-9a-f]{48}$"}},required:["target_workflow","target_ref","target_inputs"],additionalProperties:false}},
{name:"get_task_status",description:"Risk: read. Read persisted task/Runner status for a task owned by the signed requesting user in the bound repository; tasks outside that scope return task_not_found.",inputSchema:{type:"object",properties:{task_id:{type:"string",pattern:"^task-[A-Za-z0-9][A-Za-z0-9._:-]{7,100}$"},repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"}},required:["task_id"],additionalProperties:false}},
{name:"get_file",description:"Read a file from a configured allowlisted repository.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},path:{type:"string"},branch:{type:"string"}},required:["repo","path"],additionalProperties:false}},
{name:"get_file_range",description:"Risk: read. Read an inclusive line range from an allowlisted repository file. The server fetches the full file and returns at most MCP_FILE_RANGE_MAX_LINES (default 200, maximum 2000) lines per call; truncated results include next_start_line.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},path:{type:"string"},branch:{type:"string"},start_line:{type:"integer",minimum:1},end_line:{type:"integer",minimum:1}},required:["repo","path","start_line","end_line"],additionalProperties:false},outputSchema:{type:"object",properties:{repository:{type:"string"},path:{type:"string"},branch:{type:"string"},start_line:{type:"integer"},end_line:{type:"integer"},total_lines:{type:"integer"},total_bytes:{type:"integer"},truncated:{type:"boolean"},next_start_line:{type:["integer","null"]},content:{type:"string"}},required:["repository","path","branch","start_line","end_line","total_lines","total_bytes","truncated","next_start_line","content"],additionalProperties:false}},
 {name:"search_code_context",description:"Risk: read. Search code and return matching line numbers with bounded surrounding context.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},query:{type:"string",minLength:1,maxLength:256},context_lines:{type:"integer",minimum:0,maximum:10},per_page:{type:"integer",minimum:1,maximum:30},page:{type:"integer",minimum:1}},required:["repo","query"],additionalProperties:false}},
 {name:"list_file_commits",description:"Risk: read. List commits that changed a specific file, optionally scoped to a branch.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},path:{type:"string"},branch:{type:"string"},per_page:{type:"integer",minimum:1,maximum:100},page:{type:"integer",minimum:1}},required:["repo","path"],additionalProperties:false}},
 {name:"get_pr_diff",description:"Risk: read. Read a pull request unified diff, bounded to 200000 characters.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},pr_number:{type:"integer",minimum:1}},required:["repo","pr_number"],additionalProperties:false}},
 {name:"get_check_status",description:"Risk: read. Aggregate commit check-runs and legacy statuses into success, pending, failure or no_checks.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},ref:{type:"string"}},required:["repo","ref"],additionalProperties:false}},
 {name:"batch_patch",description:"Risk: write. Apply exact unique-match patches to multiple files and advance the branch once with a single commit; validation failures leave the branch ref unchanged.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},branch:{type:"string"},patches:{type:"array",minItems:1,maxItems:20,items:{type:"object",properties:{path:{type:"string"},search:{oneOf:[{type:"string",minLength:1},{type:"array",items:{type:"string",minLength:1},minItems:1,maxItems:50}]},replace:{oneOf:[{type:"string"},{type:"array",items:{type:"string"},minItems:1,maxItems:50}]}},required:["path","search","replace"],additionalProperties:false}},message:{type:"string",maxLength:500}},required:["repo","branch","patches"],additionalProperties:false}},
 {name:"move_file",description:"Risk: write. Move a file path within one non-default, unprotected branch in a single Git tree commit.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},branch:{type:"string"},from_path:{type:"string"},to_path:{type:"string"},message:{type:"string",maxLength:500}},required:["repo","branch","from_path","to_path"],additionalProperties:false}},
 {name:"create_tag",description:"Risk: write. Create an annotated Git tag pointing to an existing commit SHA.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},tag:{type:"string"},target_sha:{type:"string",pattern:"^[0-9a-fA-F]{40}$"},message:{type:"string",maxLength:500}},required:["repo","tag","target_sha"],additionalProperties:false}},
 {name:"create_release",description:"Risk: write. Create a GitHub Release for an existing tag.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},tag_name:{type:"string"},name:{type:"string"},body:{type:"string"},draft:{type:"boolean"},prerelease:{type:"boolean"},generate_release_notes:{type:"boolean"},target_commitish:{type:"string"}},required:["repo","tag_name"],additionalProperties:false}},
 {name:"list_secret_names",description:"Risk: secret (metadata read only). List repository Actions secret names and timestamps; never returns secret values.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},per_page:{type:"integer",minimum:1,maximum:100},page:{type:"integer",minimum:1}},required:["repo"],additionalProperties:false}},
 {name:"set_secret",description:"Risk: secret (write). Encrypt a repository Actions secret with GitHub's public key using Libsodium sealed boxes; plaintext is never returned or logged.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},secret_name:{type:"string",pattern:"^[A-Za-z_][A-Za-z0-9_]*$",maxLength:256},secret_value:{type:"string",minLength:1,maxLength:49152}},required:["repo","secret_name","secret_value"],additionalProperties:false}},
 {name:"list_variable_names",description:"Risk: read. List repository Actions variable names and timestamps; never returns variable values.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},per_page:{type:"integer",minimum:1,maximum:100},page:{type:"integer",minimum:1}},required:["repo"],additionalProperties:false}},
 {name:"set_variable",description:"Risk: write. Create or update a repository Actions variable without echoing its value.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},variable_name:{type:"string",pattern:"^[A-Za-z_][A-Za-z0-9_]*$",maxLength:256},value:{type:"string",maxLength:49152}},required:["repo","variable_name","value"],additionalProperties:false}},
 {name:"download_artifact",description:"Risk: read. Read artifact metadata or retrieve complete text log files by page; page_size is limited to 2000 lines.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},artifact_id:{type:"integer",minimum:1},file:{type:"string",maxLength:256},page:{type:"integer",minimum:1},page_size:{type:"integer",minimum:1,maximum:2000}},required:["repo","artifact_id"],additionalProperties:false}},
 {name:"rerun_failed_jobs",description:"Risk: write. Request rerun of only failed jobs in a workflow run.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},run_id:{type:"integer",minimum:1}},required:["repo","run_id"],additionalProperties:false}},
{name:"update_file",description:"Update a file in a configured allowlisted repository; non-default and unprotected branches only.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},path:{type:"string"},branch:{type:"string"},content:{type:"string"},message:{type:"string"}},required:["repo","path","branch","content"],additionalProperties:false}},
{name:"get_branch_protection",description:"Read branch protection in a configured allowlisted repository.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},branch:{type:"string"}},required:["repo","branch"],additionalProperties:false}},
{name:"get_repo",description:"GitHub get_repo operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"}},required:["repo"],additionalProperties:false}},
{name:"list_repos",description:"GitHub list_repos operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"sort":{"type":"string"},"direction":{"type":"string","enum":["asc","desc"]},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:[],additionalProperties:false}},
{name:"search_code",description:"Search code in a configured allowlisted repository or across the account.",inputSchema:{type:"object",properties:{"query":{"type":"string"},"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["query"],additionalProperties:false}},
{name:"search_repos",description:"GitHub search_repos operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"query":{"type":"string"},"sort":{"type":"string"},"order":{"type":"string","enum":["asc","desc"]},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["query"],additionalProperties:false}},
{name:"list_branches",description:"GitHub list_branches operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo"],additionalProperties:false}},
{name:"get_branch",description:"GitHub get_branch operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"branch":{"type":"string"}},required:["repo","branch"],additionalProperties:false}},
{name:"create_branch",description:"GitHub create_branch operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"branch":{"type":"string"},"base_ref":{"type":"string"}},required:["repo","branch"],additionalProperties:false}},
{name:"delete_branch",description:"Delete an unprotected non-default branch in a configured allowlisted repository and verify absence.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"branch":{"type":"string"}},required:["repo","branch"],additionalProperties:false}},
{name:"list_commits",description:"GitHub list_commits operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"branch":{"type":"string"},"path":{"type":"string"},"author":{"type":"string"},"since":{"type":"string"},"until":{"type":"string"},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo"],additionalProperties:false}},
{name:"get_commit",description:"GitHub get_commit operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"ref":{"type":"string"}},required:["repo","ref"],additionalProperties:false}},

{name:"get_ref",description:"Read a Git reference in an authorized repository.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},ref:{type:"string"}},required:["repo","ref"],additionalProperties:false}},
{name:"get_tree",description:"Read a Git tree by SHA; recursive=true includes nested entries.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},tree_sha:{type:"string",pattern:"^[0-9a-fA-F]{40}$"},recursive:{type:"boolean"}},required:["repo","tree_sha"],additionalProperties:false}},
{name:"create_blob",description:"Create a Git blob from complete UTF-8/base64 content or ordered string chunks (up to 20 MiB total).",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$"},content:{type:"string"},chunks:{type:"array",items:{type:"string"},minItems:1,maxItems:256},encoding:{type:"string",enum:["utf-8","base64"]}},required:["repo"],anyOf:[{required:["content"]},{required:["chunks"]}],additionalProperties:false}},
{name:"blob_upload_start",description:"Start a signed, task-scoped Durable Object Git Blob upload. Append ordered chunks of at most 32 KiB each; total content is limited to 20 MiB, then finalize to create the Git Blob.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$"},total_size:{type:"integer",minimum:1,maximum:20971520},purpose:{type:"string",minLength:1,maxLength:160},encoding:{type:"string",enum:["utf-8","base64"]}},required:["repo","total_size","purpose"],additionalProperties:false}},
{name:"blob_upload_append",description:"Append the next ordered chunk (maximum 32 KiB per chunk) to a signed, task-scoped Git Blob upload session; the complete upload is limited to 20 MiB.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$"},upload_id:{type:"string",pattern:"^blob-upload-[0-9a-f-]{36}$"},sequence:{type:"integer",minimum:0},chunk:{type:"string",minLength:1}},required:["repo","upload_id","sequence","chunk"],additionalProperties:false}},
{name:"blob_upload_finalize",description:"Finalize a complete signed, task-scoped Git Blob upload (maximum 20 MiB total; 32 KiB maximum per appended chunk) and return its Git Blob SHA.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$"},upload_id:{type:"string",pattern:"^blob-upload-[0-9a-f-]{36}$"}},required:["repo","upload_id"],additionalProperties:false}},
{name:"create_tree",description:"Create a Git tree from validated blob/tree/commit entries in an authorized repository.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},base_tree:{type:"string",pattern:"^[0-9a-fA-F]{40}$"},tree:{type:"array",minItems:1,maxItems:1000,items:{type:"object",properties:{path:{type:"string"},mode:{type:"string",enum:["100644","100755","040000","160000","120000"]},type:{type:"string",enum:["blob","tree","commit"]},sha:{type:"string",pattern:"^[0-9a-fA-F]{40}$"}},required:["path","mode","type","sha"],additionalProperties:false}}},required:["repo","tree"],additionalProperties:false}},
{name:"create_commit",description:"Create a Git commit with a tree and one or more parent commits.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},message:{type:"string",minLength:1,maxLength:5000},tree_sha:{type:"string",pattern:"^[0-9a-fA-F]{40}$"},parents:{type:"array",items:{type:"string",pattern:"^[0-9a-fA-F]{40}$"},minItems:1,maxItems:20}},required:["repo","message","tree_sha","parents"],additionalProperties:false}},
{name:"update_ref",description:"Update an existing non-default branch ref; main, master, protected and default branches are rejected. Optional expected_sha checks the current head before updating.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},ref:{type:"string"},sha:{type:"string",pattern:"^[0-9a-fA-F]{40}$"},force:{type:"boolean"},expected_sha:{type:"string",pattern:"^[0-9a-fA-F]{40}$"}},required:["repo","ref","sha"],additionalProperties:false}},

{name:"patch_file",description:"Apply exact unique-match patches to a file on an existing non-default, unprotected branch using Git Blob/Tree/Commit APIs.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},branch:{type:"string",minLength:1},path:{type:"string",minLength:1},search:{oneOf:[{type:"string",minLength:1},{type:"array",items:{type:"string",minLength:1},minItems:1,maxItems:50}]},replace:{oneOf:[{type:"string"},{type:"array",items:{type:"string"},minItems:1,maxItems:50}]},message:{type:"string",maxLength:500}},required:["repo","branch","path","search","replace"],additionalProperties:false}},
{name:"compare_commits",description:"GitHub compare_commits operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"base":{"type":"string"},"head":{"type":"string"}},required:["repo","base","head"],additionalProperties:false}},
{name:"create_file",description:"GitHub create_file operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"path":{"type":"string"},"content":{"type":"string"},"branch":{"type":"string"},"message":{"type":"string"}},required:["repo","path","content","branch"],additionalProperties:false}},
{name:"delete_file",description:"GitHub delete_file operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"path":{"type":"string"},"branch":{"type":"string"},"message":{"type":"string"}},required:["repo","path","branch"],additionalProperties:false}},
{name:"list_directory",description:"GitHub list_directory operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"path":{"type":"string"},"branch":{"type":"string"}},required:["repo"],additionalProperties:false}},
{name:"list_prs",description:"GitHub list_prs operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"state":{"type":"string","enum":["open","closed","all"]},"head":{"type":"string"},"base":{"type":"string"},"sort":{"type":"string"},"direction":{"type":"string","enum":["asc","desc"]},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo"],additionalProperties:false}},
{name:"get_pr",description:"GitHub get_pr operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr_number":{"type":"integer","minimum":1}},required:["repo","pr_number"],additionalProperties:false}},
{name:"create_pr",description:"GitHub create_pr operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"title":{"type":"string"},"head":{"type":"string"},"base":{"type":"string"},"body":{"type":"string"},"draft":{"type":"boolean"},"maintainer_can_modify":{"type":"boolean"}},required:["repo","title","head","base"],additionalProperties:false}},
{name:"update_pr",description:"GitHub update_pr operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr_number":{"type":"integer","minimum":1},"title":{"type":"string"},"body":{"type":"string"},"state":{"type":"string","enum":["open","closed"]},"base":{"type":"string"},"maintainer_can_modify":{"type":"boolean"}},required:["repo","pr_number"],additionalProperties:false}},
{name:"close_pr",description:"GitHub close_pr operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr_number":{"type":"integer","minimum":1}},required:["repo","pr_number"],additionalProperties:false}},
{name:"merge_pr",description:"GitHub merge_pr operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr_number":{"type":"integer","minimum":1},"sha":{"type":"string"},"merge_method":{"type":"string","enum":["merge","squash","rebase"]},"commit_title":{"type":"string"},"commit_message":{"type":"string"}},required:["repo","pr_number"],additionalProperties:false}},
{name:"list_pr_files",description:"GitHub list_pr_files operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr_number":{"type":"integer","minimum":1},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo","pr_number"],additionalProperties:false}},
{name:"list_pr_reviews",description:"GitHub list_pr_reviews operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr_number":{"type":"integer","minimum":1},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo","pr_number"],additionalProperties:false}},
{name:"create_pr_review",description:"GitHub create_pr_review operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr_number":{"type":"integer","minimum":1},"event":{"type":"string","enum":["APPROVE","REQUEST_CHANGES","COMMENT"]},"body":{"type":"string"},"comments":{"type":"array","items":{"type":"object"}},"commit_id":{"type":"string"}},required:["repo","pr_number","event"],additionalProperties:false}},
{name:"add_pr_comment",description:"GitHub add_pr_comment operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr_number":{"type":"integer","minimum":1},"comment":{"type":"string"}},required:["repo","pr_number","comment"],additionalProperties:false}},
{name:"list_issues",description:"GitHub list_issues operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"state":{"type":"string","enum":["open","closed","all"]},"labels":{"type":"string"},"assignee":{"type":"string"},"creator":{"type":"string"},"mentioned":{"type":"string"},"sort":{"type":"string"},"direction":{"type":"string","enum":["asc","desc"]},"since":{"type":"string"},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo"],additionalProperties:false}},
{name:"get_issue",description:"GitHub get_issue operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"issue_number":{"type":"integer","minimum":1}},required:["repo","issue_number"],additionalProperties:false}},
{name:"create_issue",description:"GitHub create_issue operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"title":{"type":"string"},"body":{"type":"string"},"assignees":{"type":"array","items":{"type":"string"}},"labels":{"type":"array","items":{"type":"string"}},"milestone":{"type":"integer","minimum":1}},required:["repo","title"],additionalProperties:false}},
{name:"update_issue",description:"Risk: write. Update an issue including optional labels and assignees in a configured allowlisted repository.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"issue_number":{"type":"integer","minimum":1},"title":{"type":"string"},"body":{"type":"string"},"state":{"type":"string","enum":["open","closed"]},"assignees":{"type":"array","items":{"type":"string"}},"labels":{"type":"array","items":{"type":"string"}},"milestone":{"type":"integer","minimum":1}},required:["repo","issue_number"],additionalProperties:false}},
{name:"close_issue",description:"GitHub close_issue operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"issue_number":{"type":"integer","minimum":1}},required:["repo","issue_number"],additionalProperties:false}},
{name:"add_issue_comment",description:"GitHub add_issue_comment operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"issue_number":{"type":"integer","minimum":1},"comment":{"type":"string"}},required:["repo","issue_number","comment"],additionalProperties:false}},
{name:"list_workflows",description:"GitHub list_workflows operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo"],additionalProperties:false}},
{name:"list_runs",description:"GitHub list_runs operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"actor":{"type":"string"},"branch":{"type":"string"},"event":{"type":"string"},"status":{"type":"string"},"created":{"type":"string"},"head_sha":{"type":"string"},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo"],additionalProperties:false}},
{name:"get_run",description:"GitHub get_run operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"run_id":{"type":"integer","minimum":1}},required:["repo","run_id"],additionalProperties:false}},
{name:"list_run_jobs",description:"GitHub list_run_jobs operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"run_id":{"type":"integer","minimum":1},"filter":{"type":"string","enum":["latest","all"]},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo","run_id"],additionalProperties:false}},
{name:"get_job_logs",description:"GitHub get_job_logs operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"job_id":{"type":"integer","minimum":1}},required:["repo","job_id"],additionalProperties:false}},
{name:"cancel_run",description:"GitHub cancel_run operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"run_id":{"type":"integer","minimum":1}},required:["repo","run_id"],additionalProperties:false}},
{name:"rerun_run",description:"GitHub rerun_run operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"run_id":{"type":"integer","minimum":1}},required:["repo","run_id"],additionalProperties:false}},
{name:"list_releases",description:"GitHub list_releases operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo"],additionalProperties:false}},
{name:"get_release",description:"GitHub get_release operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"release_id":{"type":"integer","minimum":1},"tag":{"type":"string"}},required:["repo"],additionalProperties:false}},
{name:"list_tags",description:"GitHub list_tags operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"per_page":{"type":"integer","minimum":1,"maximum":100},"page":{"type":"integer","minimum":1}},required:["repo"],additionalProperties:false}},
{name:"get_rate_limit",description:"GitHub get_rate_limit operation scoped to caller authorized repository allowlist; GitHub permissions and HTTP errors are returned faithfully.",inputSchema:{type:"object",properties:{},required:[],additionalProperties:false}},
{name:"get_token_permissions",description:"Probe token identity, rate limits and repository permissions without disclosing the token.",inputSchema:{type:"object",properties:{repo:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"}},required:[],additionalProperties:false}},
{name:"codespaces_list",description:"Read the authenticated user Codespaces using the fixed GET /user/codespaces endpoint; returns only status, count, name, state and repository.",inputSchema:{type:"object",properties:{},required:[],additionalProperties:false}}
];;
export { BlobUploadSession };
// Internal write-loop self-check relay: the main Worker sits behind
// Cloudflare Access, so operators reach its self-check endpoint through
// this Worker's dispatch-token auth + GATEWAY service binding, minting
// the same short-lived HMAC service context as get_task_status.
async function forwardInternal(request, env, internalPath) {
  const authorization = request.headers.get("Authorization") || "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const primary = typeof env?.MCP_DISPATCH_TOKEN === "string" ? env.MCP_DISPATCH_TOKEN : "";
  const secondary = typeof env?.MCP_DISPATCH_TOKEN_SECONDARY === "string" ? env.MCP_DISPATCH_TOKEN_SECONDARY : "";
  const matched = [primary, secondary].filter((token) => token && eq(supplied, token));
  if (!matched.length) return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
  if (!env?.GATEWAY || typeof env.GATEWAY.fetch !== "function") {
    return new Response(JSON.stringify({ ok: false, code: "self_check_gateway_binding_unavailable" }), { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }
  const now = Math.floor(Date.now() / 1000);
  const payload = encodeB64url(enc.encode(JSON.stringify({
    iss: "my-github-mcp", aud: "self-check", scope: "write_loop.selfcheck",
    method: "POST", path: internalPath,
    iat: now, exp: now + 60, nonce: crypto.randomUUID(),
  })));
  const key = await crypto.subtle.importKey("raw", enc.encode(matched[0]), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = encodeB64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload))));
  return env.GATEWAY.fetch(new Request("https://gateway.internal" + internalPath, {
    method: "POST", redirect: "error", cache: "no-store",
    headers: {
      Authorization: "Bearer " + matched[0],
      "X-Openmanus-Context": payload,
      "X-Openmanus-Signature": signature,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: "{}",
  }));
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/internal/self-check/write-loop" || url.pathname === "/internal/model-probe") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { "Cache-Control": "no-store" } });
      return forwardInternal(request, env, url.pathname === "/internal/model-probe" ? "/api/internal/model-probe" : "/api/internal/self-check/write-loop");
    }
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    const hasPrimary = typeof env.MCP_DISPATCH_TOKEN === "string" && env.MCP_DISPATCH_TOKEN.length > 0;
    const hasSecondary = typeof env.MCP_DISPATCH_TOKEN_SECONDARY === "string" && env.MCP_DISPATCH_TOKEN_SECONDARY.length > 0;
    const hasVerification = typeof env.MCP_VERIFY_TOKEN === "string" && env.MCP_VERIFY_TOKEN.length > 0;
    if (!hasPrimary && !hasSecondary && !hasVerification) return new Response("Service unavailable", { status: 503 });
    const authorization = request.headers.get("Authorization");
    const headerToken = authorization === null ? null : (authorization.startsWith("Bearer ") ? authorization.slice(7) : "");
    const queryToken = url.searchParams.get("access_token") || url.searchParams.get("token") || "";
    const supplied = headerToken !== null ? headerToken : queryToken;
    if (!isAcceptedDispatchToken(supplied, env)) return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    let body;
    try { body = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
    if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") return err(body?.id ?? null, -32600, "Invalid Request");
    if (isVerificationToken(supplied, env) && body.method !== "tools/list") {
      return new Response("Forbidden", { status: 403, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    }
    const id = body.id ?? null;
    if (body.method === "initialize") return out(id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "my-github-mcp", version: "2.2.0" } });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });
    if (body.method === "tools/list") return out(id, { tools: TOOLS });
    if (body.method !== "tools/call") return err(id, -32601, "Method not allowed");
    const params = body.params || {}, name = params.name, args = params.arguments || {};
    if (!args || typeof args !== "object" || Array.isArray(args)) return err(id, -32602, "Invalid arguments");
    const hasSignedGatewayContext = !!(request.headers.get("X-Openmanus-Context") || request.headers.get("X-Openmanus-Signature"));
    let context;
    if (hasSignedGatewayContext) {
      try { context = await verifyContext(request, env, name, args); }
      catch (error) { return err(id, -32001, "Gateway authorization context required"); }
    } else if (name === "get_task_status") {
      return err(id, -32001, "signed_task_status_context_required");
    } else {
      try { context = await prepareDirectBearerContext(env, name, args); }
      catch (error) { return err(id, -32001, String(error?.message || "Direct bearer authorization failed").slice(0, 160)); }
    }
    try {
      const result = await callTool(name, args, context, env);
      return out(id, result);
    } catch (error) {
      console.error("mcp_tool_failed", name, String(error?.message || error).slice(0, 300));
      return err(id, -32000, String(error?.message || "Tool execution failed").slice(0, 300));
    }
  }
};