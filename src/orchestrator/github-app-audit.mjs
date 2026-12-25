import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";

function safeFailureCode(error) {
  const candidate = String(error?.message || error || "").split(":")[0].trim();
  return /^[a-z][a-z0-9_]{0,79}$/i.test(candidate) ? candidate : "installation_stage_failed";
}

export async function writeInstallationStage(env, userId, stage, details = {}) {
  const outcome = details.outcome === "failure" ? "failure" : "success";
  const installationId = String(details.installationId || "");
  const repository = String(details.repositoryFullName || "");
  const payload = {
    stage: String(stage || "unknown").slice(0, 64),
    outcome,
    failure_code: outcome === "failure" ? safeFailureCode(details.error || details.failureCode) : null,
    installation_id: /^\\d+$/.test(installationId) ? installationId : null,
    repository_full_name: /^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$/.test(repository) ? repository : null,
    repository_in_authorized_list: typeof details.repositoryInAuthorizedList === "boolean" ? details.repositoryInAuthorizedList : null,
    repository_selected: typeof details.repositorySelected === "boolean" ? details.repositorySelected : null,
    repository_count: Number.isSafeInteger(details.repositoryCount) && details.repositoryCount >= 0 ? details.repositoryCount : null,
    http_status: Number.isInteger(details.error?.status) ? details.error.status : null,
  };
  const task = { userId, repo: "__connections__", taskId: "github-app-installation", correlationId: "github-installation-" + crypto.randomUUID() };
  await auditFor(env, task).write(buildEventEnvelope(task, "github.app.installation.stage", payload));
}
