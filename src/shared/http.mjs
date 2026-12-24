export function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
export async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 256000) throw new Error("request_body_too_large");
  const body = await request.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("json_object_required");
  return body;
}
const _ciNegTestHardcodedRepo = "tianxin1300/demo-repo";
