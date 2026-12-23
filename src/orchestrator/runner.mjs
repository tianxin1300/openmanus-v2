import {
  getBranch,
  findBranch,
  listRepositoryFiles,
  readRepositoryFiles,
  createBranch,
  patchFiles,
  waitForChecks,
  createPullRequest,
  mergePullRequest,
  requiresDeployment,
} from "../tools/github.mjs";
import { updateTaskRecord, getTaskRecord } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { mergeModelPlan } from "./plan.mjs";
import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { updateExecutionOperation } from "../contracts/v1/execution-context.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { parseModelJson } from "../providers/keys.mjs";

const RESUME_STOP_STATES = new Set([
  "AWAITING_APPROVAL",
  "DELIVERED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
  "TIMED_OUT",
  "PARTIALLY_DELIVERED",
]);

function authorizeTask(task, capability) {
  const context = task.executionContext;
  if (!context?.identity || !context?.authorization?.resourceScope) throw new Error("execution_context_required");
  const principal = {
    ...context.identity,
    capabilitySet: context.authorization.capabilitySet,
    resourceScope: context.authorization.resourceScope,
  };
  const resource = context.authorization.resourceScope;
  const decision = evaluatePolicy({ principal, capability, resource });
  if (!decision.allowed) throw new Error("policy_denied:" + decision.reason);
  const envCheck = assertPolicyBinding({
    context: {
      user: context.user || context.identity.userId,
      repo: context.repo || resource.projectId,
      ref: context.ref || task.ref || "main",
      task_id: context.task_id || task.taskId,
    },
    policyDecision: decision,
    scope: {
      principal: resource.tenantId,
      repo: resource.projectId,
      ref: context.ref || task.ref || "main",
      task: resource.resourceId,
    },
  });
  if (!envCheck.ok) throw new Error("policy_denied:" + envCheck.reason);
}

async function readTask(env, task) {
  authorizeTask(task, "task:read");
  return getTaskRecord(env, task.userId, task.repo, task.taskId);
}

async function save(env, task, status = null, patch = {}) {
  authorizeTask(task, "task:advance");
  return updateTaskRecord(env, task, status, patch);
}

async function audit(env, task, type, payload) {
  authorizeTask(task, "audit:append");
  await auditFor(env, task).write(buildEventEnvelope(task, type, payload));
}

function nextOpPatch(task, op) {
  if (!task?.executionContext) return {};
  return { executionContext: updateExecutionOperation(task.executionContext, op) };
}

async function checkCancel(env, task) {
  const current = await readTask(env, task);
  if (!current || current.status === "CANCELLED") throw new Error("task_cancelled");
  Object.assign(task, current);
}

function corrections(task) {
  return (task.messages || []).slice(1).map((m) => m.content).join("\n");
}

function attachmentContext(task) {
  const items = Array.isArray(task.attachments) ? task.attachments : [];
  return items.map((a) => ({
    kind: a.kind || "file",
    name: a.name || "",
    ...(a.path ? { path: a.path } : {}),
    ...(a.content ? { content: String(a.content).slice(0, 16000) } : {}),
  }));
}

export async function executeCodeTask(env, task, provider) {
  try {
    if (!task || RESUME_STOP_STATES.has(task.status)) return;
    await checkCancel(env, task);
    if (RESUME_STOP_STATES.has(task.status)) return;

    if (task.status === "CONTEXT_BOUND") {
      await audit(env, task, "task.planning.started", {});
      await save(env, task, "PLANNED");
    }
    if (task.status === "PLANNED") {
      if (!task.steps?.some((s) => s.source === "model")) throw new Error("model_plan_empty");
      await audit(env, task, "task.plan.authorized", { modelSteps: task.steps.filter((s) => s.source === "model").length });
      await save(env, task, "AUTHORIZED", { steps: task.steps });
    }

    await checkCancel(env, task);
    const branch = task.branch || ("code/task-" + task.taskId.slice(0, 12));
    if (task.status === "AUTHORIZED") {
      authorizeTask(task, "github:read");
      const [main, existingBranch] = await Promise.all([
        getBranch(env, task.repo, "main"),
        findBranch(env, task.repo, branch),
      ]);
      if (existingBranch?.commit?.sha) {
        await audit(env, task, "git.branch.reused", { branch, headSha: existingBranch.commit.sha });
      } else {
        await audit(env, task, "git.branch.create.requested", { branch, baseSha: main.commit.sha });
        authorizeTask(task, "github:branch:create");
        await createBranch(env, task.repo, branch, main.commit.sha);
      }
      await save(env, task, "ASSIGNED", { branch, baseSha: task.baseSha || main.commit.sha });
    }
    if (task.status === "ASSIGNED") {
      await save(env, task, "EXECUTING");
    }

    let totalChanges = Array.isArray(task.diff) ? task.diff.length : 0;
    if (task.status === "EXECUTING") {
      for (let iteration = 0; iteration < 12; iteration++) {
        await checkCancel(env, task);
        const current = task.steps.filter((s) => s.source === "model");
        const next = current.find((s) => s.status !== "completed");
        if (!next) break;
        if (next.status !== "in_progress") {
          task.steps = task.steps.map((s) => (s.source === "model" ? { ...s, status: s.id === next.id ? "in_progress" : s.status } : s));
          await audit(env, task, "task.step.started", { stepId: next.id, title: next.title });
          await save(env, task, "EXECUTING", { steps: task.steps });
        }
        authorizeTask(task, "github:read");
        const branchHead = await getBranch(env, task.repo, branch);
        authorizeTask(task, "github:read");
        const files = await listRepositoryFiles(env, task.repo, branchHead.commit.sha);
        authorizeTask(task, "provider:invoke");
        const discovery = parseModelJson(await provider.complete([
          { role: "system", content: "Return JSON {readPaths:[...],steps?:[{id,title}]}. Select up to 8 existing repository files needed for the current implementation step. Use exact paths from the supplied file list. You may revise/add/remove future model-owned plan steps. Never create verification, CI, PR, approval, merge or deployment nodes." },
          { role: "user", content: JSON.stringify({ instruction: task.instruction, corrections: corrections(task), attachments: attachmentContext(task), currentStep: next, plan: current, repositoryFiles: files }) },
        ]));
        const readPaths = Array.isArray(discovery.readPaths) ? discovery.readPaths.slice(0, 8) : [];
        authorizeTask(task, "github:read");
        const context = await readRepositoryFiles(env, task.repo, branchHead.commit.sha, readPaths);
        let output;
        for (let retry = 0; retry < 3; retry++) {
          const latest = await readTask(env, task);
          if (!latest || latest.status === "CANCELLED") throw new Error("task_cancelled");
          Object.assign(task, latest);
          authorizeTask(task, "provider:invoke");
          output = parseModelJson(await provider.complete([
            { role: "system", content: "Implement ONLY the named current step. Return JSON {steps?:[{id,title}],patches:[{action:'create'|'patch',path,content?,search?,replace?}],summary}. Existing files must be patched with exact unique search/replace using supplied source. New files use create. Do not include verification/PR/approval nodes. No secrets, no weakening CI/security. Every file <=500 lines." },
            { role: "user", content: JSON.stringify({ instruction: task.instruction, corrections: corrections(task), attachments: attachmentContext(task), currentStep: next, plan: task.steps.filter((s) => s.source === "model"), sourceFiles: context }) },
          ]));
          const after = await readTask(env, task);
          if (!after || after.status === "CANCELLED") throw new Error("task_cancelled");
          if ((after.messages || []).length === (task.messages || []).length) break;
          Object.assign(task, after);
          if (retry === 2) throw new Error("new_correction_arrived_during_generation_retry_limit");
        }
        if (Array.isArray(output.steps)) {
          const revised = mergeModelPlan(task.steps, output.steps);
          if (!revised.some((s) => s.id === next.id && s.source === "model")) {
            task.steps = revised;
            await audit(env, task, "task.plan.revised", { removedCurrentStep: next.id });
            await save(env, task, "EXECUTING", { steps: task.steps });
            continue;
          }
          task.steps = revised.map((s) => (s.id === next.id && s.source === "model" ? { ...s, status: "in_progress" } : s));
          await audit(env, task, "task.plan.revised", { modelStepCount: task.steps.filter((s) => s.source === "model").length });
          await save(env, task, "EXECUTING", { steps: task.steps });
        }
        const patches = Array.isArray(output.patches) ? output.patches.slice(0, 20) : [];
        if (!patches.length) throw new Error("model_returned_no_patches_for_step:" + next.id);
        await checkCancel(env, task);
        authorizeTask(task, "github:read");
        const latest = await getBranch(env, task.repo, branch);
        await audit(env, task, "git.patch.requested", { stepId: next.id, paths: patches.map((p) => p.path) });
        authorizeTask(task, "github:file:write");
        const result = await patchFiles(env, task.repo, latest.commit.sha, branch, patches);
        totalChanges += result.changes.length;
        const completed = task.steps.map((s) => (s.id === next.id && s.source === "model" ? { ...s, status: "completed", evidence: { headSha: result.headSha, paths: result.changes.map((x) => x.path) } } : s));
        task.steps = completed;
        const priorDiff = task.diff || [];
        await audit(env, task, "task.step.completed", { stepId: next.id, headSha: result.headSha, paths: result.changes.map((x) => x.path) });
        const used = provider.lastUsed || task.modelUsed || null;
        const prevHist = Array.isArray(task.modelHistory) ? task.modelHistory : [];
        const nextHist = used && !prevHist.some((m) => m.provider === used.provider && m.model === used.model) ? [...prevHist, used] : prevHist;
        await save(env, task, "EXECUTING", { steps: completed, diff: [...priorDiff, ...result.changes], headSha: result.headSha, summary: output.summary || task.summary || "", modelUsed: used, modelHistory: nextHist });
      }
      if (!totalChanges) throw new Error("task_produced_no_file_changes");
      if (task.steps.some((s) => s.source === "model" && s.status !== "completed")) throw new Error("model_plan_iteration_limit");
    }

    const verifyNode = task.steps.find((s) => s.id === "server-verification");
    let ci = task.ci || null;
    if (verifyNode?.status === "completed" && ci?.runUrl) {
      if (task.status === "EXECUTING") await save(env, task, "VERIFYING", { steps: task.steps, ci });
    } else {
      if (task.status !== "VERIFYING" || verifyNode?.status !== "in_progress") {
        await audit(env, task, "task.verification.started", { headSha: task.headSha });
        task.steps = task.steps.map((s) => (s.id === verifyNode.id ? { ...s, status: "in_progress" } : s));
        await save(env, task, "VERIFYING", { steps: task.steps });
      }
      authorizeTask(task, "github:checks:read");
      ci = await waitForChecks(env, task.repo, task.headSha);
      const verify = { ...task.steps.find((s) => s.id === "server-verification"), status: "completed", evidence: { headSha: task.headSha, runUrl: ci.runUrl, conclusion: "success" } };
      task.steps = task.steps.map((s) => (s.id === verify.id ? verify : s));
      await audit(env, task, "task.verification.passed", { headSha: task.headSha, runId: ci.runId, runUrl: ci.runUrl, conclusion: "success" });
      await save(env, task, "VERIFYING", { steps: task.steps, ci });
    }

    await checkCancel(env, task);
    const prNode = task.steps.find((s) => s.id === "server-pr");
    let pr;
    if (prNode?.status === "completed" && task.pr?.url && Number.isInteger(task.pr?.number)) {
      pr = { number: task.pr.number, html_url: task.pr.url, reused: true };
    } else {
      if (prNode?.status !== "in_progress") {
        task.steps = task.steps.map((s) => (s.id === prNode.id ? { ...s, status: "in_progress" } : s));
        await save(env, task, "VERIFYING", { steps: task.steps });
      }
      await audit(env, task, "git.pr.create.requested", { branch, headSha: task.headSha });
      const artifacts = (ci?.artifacts || []).map((a) => "- [" + a.name + "](" + a.url + ")").join("\n");
      authorizeTask(task, "github:read");
      authorizeTask(task, "github:pr:create");
      pr = await createPullRequest(
        env,
        task.repo,
        branch,
        "[V2 Task] " + task.instruction.slice(0, 72),
        "Task: " + task.taskId + "\n\nSummary: " + (task.summary || "Repository changes prepared.") + "\n\nHead SHA: " + task.headSha + "\n\nCI: " + ci.runUrl + "\n\nScreenshots:\n" + (artifacts || "Screenshot artifact missing.") + "\n\nStatus: awaiting_approval. Not merged. Not deployed."
      );
      if (pr.reused) {
        await audit(env, task, "git.pr.reused", { prNumber: pr.number, url: pr.html_url, branch, headSha: task.headSha });
      }
    }
    const prStep = { ...task.steps.find((s) => s.id === "server-pr"), status: "completed", evidence: { url: pr.html_url, number: pr.number } };
    const changedPaths = Array.isArray(task.diff) ? task.diff.map((d) => d?.path).filter(Boolean) : [];
    const docsOnly = changedPaths.length > 0 && !requiresDeployment(changedPaths);
    if (task.approvalMode === "auto_merge_docs" && docsOnly && ci?.conclusion === "success") {
      try {
        authorizeTask(task, "github:pr:merge");
        const merged = await mergePullRequest(env, task.repo, pr.number, {
          sha: task.headSha,
          mergeMethod: "squash",
          commitTitle: "[V2 Task] " + String(task.instruction || ("PR #" + pr.number)).slice(0, 72),
        });
        const at = new Date().toISOString();
        const approvalDone = { ...task.steps.find((s) => s.id === "server-approval"), status: "completed", evidence: { autoMerged: true, mode: "auto_merge_docs", at, prNumber: pr.number, mergeSha: merged.sha } };
        task.steps = task.steps.map((s) => (s.id === prStep.id ? prStep : s.id === approvalDone.id ? approvalDone : s));
        const mergePayload = { prNumber: pr.number, url: pr.html_url, branch, headSha: task.headSha, mergeSha: merged.sha, autoMerged: true, needsDeploy: false };
        try {
          await audit(env, task, "git.pr.merged", mergePayload);
        } catch (auditErr) {
          const safeErr = auditErr instanceof Error ? auditErr.message : String(auditErr);
          const recovery = {
            state: "partial",
            sideEffect: "pr_merge",
            pendingEvents: [{ type: "git.pr.merged", payload: mergePayload }],
            error: safeErr,
            failedAt: at,
            attempts: 1,
            recoverable: true,
          };
          await auditFor(env, task).markPartial(recovery);
          await save(env, task, "PARTIALLY_DELIVERED", {
            steps: task.steps,
            pr: { number: pr.number, url: pr.html_url, merged: true, mergeSha: merged.sha },
            ci,
            approvedAt: at,
            approvedBy: "policy:auto_merge_docs",
            mergedAt: at,
            mergeSha: merged.sha,
            needsDeploy: false,
            autoMerged: true,
            auditState: "partial",
            auditRecovery: recovery,
            ...nextOpPatch(task, "git.pr.merge.audit_partial"),
          });
          return;
        }
        await save(env, task, "DELIVERED", {
          steps: task.steps,
          pr: { number: pr.number, url: pr.html_url, merged: true, mergeSha: merged.sha },
          ci,
          approvedAt: at,
          approvedBy: "policy:auto_merge_docs",
          mergedAt: at,
          mergeSha: merged.sha,
          needsDeploy: false,
          autoMerged: true,
          auditState: "complete",
          ...nextOpPatch(task, "task.delivered"),
        });
        return;
      } catch (mergeErr) {
        await audit(env, task, "git.pr.auto_merge_failed", { prNumber: pr.number, error: mergeErr instanceof Error ? mergeErr.message : String(mergeErr) });
      }
    }
    const approval = { ...task.steps.find((s) => s.id === "server-approval"), status: "in_progress" };
    task.steps = task.steps.map((s) => (s.id === prStep.id ? prStep : s.id === approval.id ? approval : s));
    await audit(env, task, "task.awaiting_approval", { prNumber: pr.number, url: pr.html_url, branch, headSha: task.headSha, runId: ci.runId, runUrl: ci.runUrl });
    await save(env, task, "AWAITING_APPROVAL", { steps: task.steps, pr: { number: pr.number, url: pr.html_url }, ci });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === "task_cancelled") return;
    try {
      const latest = await readTask(env, task);
      if (latest && !["CANCELLED", "FAILED"].includes(latest.status)) {
        await audit(env, latest, "task.failed", { error: message });
        const steps = latest.steps.map((s) => (s.status === "in_progress" ? { ...s, status: "failed", error: message } : s));
        await save(env, latest, "FAILED", { error: message, steps });
      }
    } catch { /* Preserve original failure; fail closed. */ }
  }
}
