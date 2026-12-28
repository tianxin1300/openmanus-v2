import { humanErrorMessage } from "./error-copy.mjs";

// Single JSON exit for user-visible APIs. A body carrying only a
// machine `error` code gets a
// human `message` injected here, so no bare English code can reach
// the UI (segment 3 bare-error sweep, invariants 4/7). Callers that
// already supply message/reply keep their exact copy.
export function json(body, status = 200) {
  let out = body;
  if (body && typeof body === "object" && !Array.isArray(body) && !body.message && !body.reply) {
    // Internal service contracts using { ok:false, code } keep their
    // exact shape; only `error` exits are user-visible.
    const code = typeof body.error === "string" && body.error ? body.error : "";
    if (code) out = { ...body, message: humanErrorMessage(code, status) };
  }
  return new Response(JSON.stringify(out), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
export async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 256000) throw new Error("request_body_too_large");
  const body = await request.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("json_object_required");
  return body;
}
