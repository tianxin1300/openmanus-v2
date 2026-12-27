// Shared service-to-service authentication for internal endpoints.
//
// Callers present the MCP dispatch token as bearer plus a short-lived
// HMAC-signed context (X-Openmanus-Context / X-Openmanus-Signature) bound
// to an exact audience, scope, method and path. Every failure mode
// collapses to null so callers answer one indistinguishable 401.
const enc = new TextEncoder();

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  return diff === 0;
}

function decodeBase64Url(value) {
  const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = s + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export function serviceTokens(env) {
  return [env?.MCP_DISPATCH_TOKEN, env?.MCP_DISPATCH_TOKEN_SECONDARY]
    .filter((value) => typeof value === "string" && value.length > 0);
}

// Returns the verified context, or null for any auth failure. `validate`
// receives the parsed context and must return true for route-specific
// fields; iss/aud/scope/method/path and the 60s window are checked here.
export async function verifyServiceContext(request, env, { aud, scope, path, validate = null }) {
  const tokens = serviceTokens(env);
  if (!tokens.length) return null;
  const authorization = request.headers.get("Authorization") || "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const payload = request.headers.get("X-Openmanus-Context") || "";
  const signature = request.headers.get("X-Openmanus-Signature") || "";
  if (!bearer || !payload || !signature) return null;
  const matched = tokens.filter((token) => timingSafeEqual(bearer, token));
  if (!matched.length) return null;
  let signatureBytes;
  try { signatureBytes = decodeBase64Url(signature); } catch { return null; }
  let verified = false;
  for (const secret of matched) {
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (await crypto.subtle.verify("HMAC", key, signatureBytes, enc.encode(payload))) { verified = true; break; }
  }
  if (!verified) return null;
  let context;
  try { context = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload))); } catch { return null; }
  const now = Math.floor(Date.now() / 1000);
  if (!context || typeof context !== "object" || Array.isArray(context) ||
      context.iss !== "my-github-mcp" || context.aud !== aud ||
      context.scope !== scope || context.method !== "POST" ||
      context.path !== path ||
      !Number.isInteger(context.iat) || !Number.isInteger(context.exp) ||
      context.iat > now + 2 || context.exp < now - 2 || context.exp <= context.iat ||
      context.exp - context.iat > 60 ||
      typeof context.nonce !== "string" || !/^[0-9a-f-]{36}$/i.test(context.nonce)) {
    return null;
  }
  if (validate && !validate(context)) return null;
  return context;
}
