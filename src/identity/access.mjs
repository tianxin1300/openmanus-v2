function decodePart(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
}
function decodeJson(value) { return JSON.parse(new TextDecoder().decode(decodePart(value))); }
export function resolveUserIdentity(claims) {
  const email = typeof claims?.email === "string" ? claims.email.trim().toLowerCase() : "";
  const subject = typeof claims?.sub === "string" ? claims.sub.trim() : "";
  const userId = email || subject;
  return validPrincipalId(userId) ? { userId, email: email || null, actorId: userId, actorType: "user", authnMethod: "cloudflare-access" } : null;
}
function validPrincipalId(value) {
  return typeof value === "string" && value.trim().length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}
export async function authenticate(request, env) {
  const token = request.headers.get("cf-access-jwt-assertion");
  const configured = env.CF_ACCESS_TEAM_DOMAIN || "";
  const issuer = configured.endsWith("/") ? configured.slice(0, -1) : configured;
  if (!token || !issuer.startsWith("https://") || !env.CF_ACCESS_AUD) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = decodeJson(parts[0]), claims = decodeJson(parts[1]), now = Math.floor(Date.now() / 1000);
    if (header.alg !== "RS256" || claims.iss !== issuer || !Number.isFinite(claims.exp) || claims.exp <= now || (claims.nbf && claims.nbf > now)) return null;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(env.CF_ACCESS_AUD)) return null;
    const response = await fetch(issuer + "/cdn-cgi/access/certs");
    if (!response.ok) return null;
    const jwks = await response.json(), jwk = jwks.keys?.find((key) => key.kid === header.kid && key.kty === "RSA");
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decodePart(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
    if (!valid) return null;
    const user = resolveUserIdentity(claims);
    if (user) return user;
    if (validPrincipalId(claims.common_name)) {
      const serviceId = "service:" + claims.common_name;
      return { userId: serviceId, email: null, actorId: serviceId, actorType: "service", serviceTokenName: claims.common_name, authnMethod: "cloudflare-access-service-token" };
    }
    return null;
  } catch { return null; }
}
