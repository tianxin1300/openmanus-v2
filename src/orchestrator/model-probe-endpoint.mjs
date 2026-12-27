// Internal model-probe endpoint. Keys stay inside the production
// Worker; the caller only receives per-model pass/fail evidence.
import { json } from "../shared/http.mjs";
import { verifyServiceContext } from "./service-auth.mjs";
import { probeModels } from "../providers/model-probe.mjs";

export const MODEL_PROBE_PATH = "/api/internal/model-probe";

export async function handleModelProbe(request, env, options = {}) {
  const context = await verifyServiceContext(request, env, {
    aud: "self-check",
    scope: "write_loop.selfcheck",
    path: MODEL_PROBE_PATH,
  });
  if (!context) return json({ ok: false, code: "unauthorized" }, 401);
  const probe = options.probeImpl || probeModels;
  const report = await probe(env, options.probeOptions || {});
  return json(report, report.ok ? 200 : 502);
}
