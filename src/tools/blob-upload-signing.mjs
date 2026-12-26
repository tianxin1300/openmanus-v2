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
export async function signedBlobHeaders(env, name, args, scope) {
  if (!["blob_upload_start", "blob_upload_append", "blob_upload_finalize"].includes(name)) return {};
  const task = scope?.task;
  const repo = String(args?.repo || "");
  if (!task || typeof task !== "object" || typeof task.userId !== "string" || !task.userId ||
      task.userId !== scope?.user?.userId || typeof task.taskId !== "string" || !task.taskId ||
      task.repo !== repo || scope.repo !== repo) fail("blob_upload_task_scope_required");
  const access = await githubAppAccessForTask(env, task, repo);
  return signAuthorizedBlobContext(env, task, repo, access, name, args);
}
export async function signAuthorizedBlobContext(env, task, repo, access, name = "blob_upload_start", args = { repo }) {
  if (typeof env?.MCP_DISPATCH_TOKEN !== "string" || !env.MCP_DISPATCH_TOKEN) fail("github_mcp_service_token_missing");
  if (!task || typeof task.userId !== "string" || !task.userId || typeof task.taskId !== "string" || !task.taskId || typeof repo !== "string" || task.repo !== repo) fail("blob_upload_task_scope_required");
  if (!access?.ok || typeof access.token !== "string" || !access.token || access.installationId === undefined || access.installationId === null || !String(access.installationId)) fail(access?.reason || "blob_upload_installation_authorization_required");
  const now = Math.floor(Date.now() / 1000);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKey(env.MCP_DISPATCH_TOKEN);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, enc.encode(access.token)));
  const context = {
    aud: "my-github-mcp", user: task.userId, task_id: task.taskId, repo,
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