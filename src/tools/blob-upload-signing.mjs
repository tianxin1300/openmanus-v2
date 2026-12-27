import { githubAppAccessForTask } from "../orchestrator/github-app.mjs";

function fail(message) { throw new Error(message); }
const enc = new TextEncoder();
function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
async function digestBody(name, args) {
  const bytes = enc.encode(JSON.stringify(canonical({ name, arguments: args || {} })));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map(value => value.toString(16).padStart(2, "0")).join("");
}
async function deriveAesKey(secret) {
  const material = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("openmanus-blob-installation-token-v1"), info: enc.encode("my-github-mcp-context-token") }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
}
const SIGNED_MCP_TOOLS = new Set(["blob_upload_start", "blob_upload_append", "blob_upload_finalize", "direct_main_write", "get_task_status"]);
export async function signedMcpHeaders(env, name, args, scope) {
  if (!SIGNED_MCP_TOOLS.has(name)) return {};
  if (scope?.directMainWriteSmokeTest === true && name !== "direct_main_write") fail("direct_main_write_smoke_scope_invalid");
  const task = scope?.task;
  const repo = String(args?.repo || "");
  if (!task || typeof task !== "object" || typeof task.userId !== "string" || !task.userId ||
      task.userId !== scope?.user?.userId || typeof task.taskId !== "string" || !task.taskId ||
      task.repo !== repo || scope.repo !== repo) fail(name === "direct_main_write" ? "direct_main_write_task_scope_required" : name === "get_task_status" ? "task_status_task_scope_required" : "blob_upload_task_scope_required");
  // Self-check tasks are minted server-side after service-token auth and
  // restricted to AUTH_ALLOWED_REPOS (enforced in validRepo); there is no
  // user GitHub App connection to resolve. The placeholder installation
  // token is never used against GitHub: blob creation uses the MCP
  // server's gateway token, and start/append are DO-local.
  const access = task.selfCheck === true
    ? { ok: true, token: "self-check", installationId: "self-check" }
    : await githubAppAccessForTask(env, task, repo);
  return signAuthorizedMcpContext(env, task, repo, access, name, args, scope);
}
export async function signAuthorizedMcpContext(env, task, repo, access, name = "blob_upload_start", args = { repo }, scope = {}) {
  if (!SIGNED_MCP_TOOLS.has(name)) fail("signed_mcp_tool_not_allowlisted");
  const smokeFailureInjection = scope?.directMainWriteSmokeTest === true;
  if (smokeFailureInjection && (name !== "direct_main_write" || env?.DIRECT_MAIN_WRITE_SMOKE_TEST_ENABLED !== "true")) fail("direct_main_write_smoke_test_disabled");
  if (typeof env?.MCP_DISPATCH_TOKEN !== "string" || !env.MCP_DISPATCH_TOKEN) fail("github_mcp_service_token_missing");
  if (!task || typeof task.userId !== "string" || !task.userId || typeof task.taskId !== "string" || !task.taskId || typeof repo !== "string" || task.repo !== repo) fail("blob_upload_task_scope_required");
  if (!access?.ok || typeof access.token !== "string" || !access.token || access.installationId === undefined || access.installationId === null || !String(access.installationId)) fail(access?.reason || "blob_upload_installation_authorization_required");
  const now = Math.floor(Date.now() / 1000);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKey(env.MCP_DISPATCH_TOKEN);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, enc.encode(access.token)));
  const context = {
    aud: "my-github-mcp", user: task.userId, task_id: task.taskId, repo, operation: name,
    ...(smokeFailureInjection ? { smoke_failure_injection: true } : {}),
    installation_id: String(access.installationId), installation_token_ciphertext: encodeBase64Url(ciphertext),
    installation_token_iv: encodeBase64Url(iv), request_id: crypto.randomUUID(), nonce: crypto.randomUUID(),
    body_sha256: await digestBody(name, args), iat: now, exp: now + 60,
    allowedRepos: [repo], allowed_paths: ["*"],
  };
  const payload = encodeBase64Url(enc.encode(JSON.stringify(context)));
  const key = await crypto.subtle.importKey("raw", enc.encode(env.MCP_DISPATCH_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = encodeBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload))));
  return { "X-Openmanus-Context": payload, "X-Openmanus-Signature": signature };
}