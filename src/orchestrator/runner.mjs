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
  isFileNotFoundError,
  describeMissingFile,
  locateFileAcrossCandidates,
} from "../tools/github.mjs";
import { updateTaskRecord, getTaskRecord } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { mergeModelPlan, normalizeTaskSteps } from "./plan.mjs";
import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { updateExecutionOperation } from "../contracts/v1/execution-context.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { persistTerminalAuditOrPartial } from "./evidence.mjs";
import { parseModelJson } from "../providers/keys.mjs";
import { githubAppAccessForTask } from "./github-app.mjs";
import { LONGDOC_SYSTEM_RULES, executeLongDocWorkStep, isLongDocRequest, preservePartialProseOnJsonError } from "./longdoc.mjs";
import { buildContinuityPromptBlock } from "./continuity.mjs";
import { looksLikeDeleteIntent } from "./pending-action.mjs";
import { humanizeToolError } from "./humanize-error.mjs";

const RESUME_STOP_STATES = new Set([
  "AWAITING_APPROVAL",
  "DELIVERED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
  "TIMED_OUT",
  "PARTIALLY_DELIVERED",
]);

async function assertInstallationAccess(env, task) {
  const access = await githubAppAccessForTask(env, task, task.repo);
  if (!access.ok) {
    const error = new Error(access.reason || "github_installation_access_denied");
    error.status = access.status || 403;
    throw error;
  }
}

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

function nextOpPatch(task, op) {
  if (!task?.executionContext) return {};
  return { executionContext: updateExecutionOperation(task.executionContext, op) };
}

async function save(env, task, status = null, patch = {}) {
  authorizeTask(task, "task:advance");
  return updateTaskRecord(env, task, status, patch);
}

async function audit(env, task, type, payload) {
  authorizeTask(task, "audit:append");
  await auditFor(env, task).write(buildEventEnvelope(task, type, payload));
}

async function checkCancel(env, task) {
  const current = await readTask(env, task);
  if (!current || current.status === "CANCELLED") throw new Error("task_cancelled");
  Object.assign(task, current);
}

function corrections(task) {
  const start = Number.isInteger(task?.turnMessageStartIndex) ? task.turnMessageStartIndex + 1 : 1;
  return (task.messages || []).slice(start).map((m) => m.content).join("\n");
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
      await save(env, task, "PLANNED", nextOpPatch(task, "task.planned"));
    }
    if (task.status === "PLANNED") {
      if (!task.steps?.some((s) => s.source === "model")) throw new Error("model_plan_empty");
      await audit(env, task, "task.plan.authorized", { modelSteps: task.steps.filter((s) => s.source === "model").length });
      await save(env, task, "AUTHORIZED", { steps: task.steps, ...nextOpPatch(task, "task.authorized") });
    }

    await checkCancel(env, task);
    let branch = task.branch || (task.branchState === "merged_main" ? ("code/task-" + task.taskId.slice(0, 12)) : (task.inheritBranch || ("code/task-" + task.taskId.slice(0, 12))));
    if (task.status === "AUTHORIZED") {
      const branchNode = task.steps.find((s) => s.id === "server-branch");
      if (branchNode && branchNode.status !== "in_progress") {
        task.steps = task.steps.map((s) => (s.id === "server-branch" ? { ...s, status: "in_progress" } : s));
        await save(env, task, "AUTHORIZED", { steps: task.steps });
      }
      authorizeTask(task, "github:read");
      await assertInstallationAccess(env, task);
      const [main, existingBranch] = await Promise.all([
        getBranch(env, task.repo, "main", { task }),
        findBranch(env, task.repo, branch, { task }),
      ]);
      const branchSha = existingBranch?.commit?.sha || main.commit.sha;
      if (existingBranch?.commit?.sha) {
        await audit(env, task, "git.branch.reused", { branch, headSha: existingBranch.commit.sha });
      } else {
        await audit(env, task, "git.branch.create.requested", { branch, baseSha: main.commit.sha });
        authorizeTask(task, "github:branch:create");
        await assertInstallationAccess(env, task);
        await createBranch(env, task.repo, branch, main.commit.sha, { task });
      }
      const nextSteps = task.steps.map((s) => (
        s.id === "server-branch" ? { ...s, status: "completed", evidence: { branch, headSha: branchSha } } : s
      ));
      await save(env, task, "ASSIGNED", { branch, baseSha: task.baseSha || main.commit.sha, steps: nextSteps, ...nextOpPatch(task, "git.branch.assigned") });
    }
    if (task.status === "ASSIGNED") {
      await save(env, task, "EXECUTING", nextOpPatch(task, "task.executing"));
    }

    let totalChanges = Array.isArray(task.diff) ? task.diff.length : 0;
    const isDeleteTask = task.resolvedAction?.actionType === "delete_file" || looksLikeDeleteIntent(task.instruction);
    if (task.status === "EXECUTING" && !isDeleteTask && isLongDocRequest(task.instruction, task)) {
      const longRes = await executeLongDocWorkStep({
        env, task, branch, provider, checkCancel, authorizeTask, assertInstallationAccess, audit, save, nextOpPatch, getBranch, patchFiles,
      });
      totalChanges += longRes.paths.length;
    } else if (task.status === "EXECUTING") {
      const normalizedSteps = normalizeTaskSteps(task.steps);
      if (JSON.stringify(normalizedSteps) !== JSON.stringify(task.steps)) {
        task.steps = normalizedSteps;
        await audit(env, task, "task.plan.normalized", { modelStepCount: task.steps.filter((s) => s.source === "model").length });
        await save(env, task, "EXECUTING", { steps: task.steps });
      }
      const continuityBlock = buildContinuityPromptBlock({
        rootThreadId: task.rootThreadId || task.taskId,
        ancestorTaskId: task.lastWorkTaskId || task.parentTaskId || null,
        ancestorStatus: task.status,
        branchState: task.branchState || "none",
        boundBranch: task.boundBranch || branch,
        boundPr: task.boundPr || task.inheritPr || task.mergedFromPr || null,
        mergedFromSha: task.mergedFromSha || null,
        inheritDiff: Array.isArray(task.inheritDiff) ? task.inheritDiff : [],
        associatedPrNumbers: Array.isArray(task.associatedPrNumbers) ? task.associatedPrNumbers : (task.preferredPrNumber ? [task.preferredPrNumber] : []),
      }, task.instruction);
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
        await assertInstallationAccess(env, task);
        let branchHead = await getBranch(env, task.repo, branch, { task });
        authorizeTask(task, "github:read");
        await assertInstallationAccess(env, task);
        const files = await listRepositoryFiles(env, task.repo, branchHead.commit.sha, { task });
        let patches = [];
        let output = {};
        if (task.resolvedAction?.actionType === "delete_file" && Array.isArray(task.resolvedAction.targetPaths) && task.resolvedAction.targetPaths.length) {
          const resolvedDeletePaths = [];
          for (const targetPath of task.resolvedAction.targetPaths) {
            if (files.some((f) => f.path === targetPath)) {
              resolvedDeletePaths.push(targetPath);
            } else {
              const located = await locateFileAcrossCandidates(env, task.repo, targetPath, { task }, {
                currentBranch: branch,
                parentBranch: task.inheritBranch || task.boundBranch || null,
                parentPr: task.inheritPr || task.boundPr || null,
                preferredPrNumber: task.preferredPrNumber || task.boundPr?.number || task.inheritPr?.number || null,
              });
              if (located.found) {
                if (located.branch !== branch && located.branch !== "main") {
                  const targetNote = located.pr?.number ? "（PR #" + located.pr.number + "，分支「" + located.branch + "」）" : "（分支「" + located.branch + "」）";
                  const notice = "已在" + targetNote + "自动定位到文件「" + targetPath + "」并自动切换执行。";
                  await audit(env, task, "git.branch.auto_switched", { path: targetPath, fromBranch: branch, toBranch: located.branch, source: located.source, prNumber: located.pr?.number || null });
                  await save(env, task, "EXECUTING", { branchSwitchNotice: notice, branch: located.branch, headSha: located.headSha, ...(located.pr ? { boundPr: located.pr } : {}) });
                  branch = located.branch;
                  branchHead = { commit: { sha: located.headSha } };
                }
                resolvedDeletePaths.push(targetPath);
              } else {
                const friendly = await describeMissingFile(env, task.repo, branch, targetPath, { task });
                throw new Error(friendly.message);
              }
            }
          }
          patches = resolvedDeletePaths.map((p) => ({ action: "delete", path: p, message: "chore: delete " + p }));
          output = { summary: "已删除文件：" + resolvedDeletePaths.join("、") };
        } else {
          authorizeTask(task, "provider:invoke");
          const discovery = parseModelJson(await provider.complete([
            { role: "system", content: "Return JSON {readPaths:[...],steps?:[{id,title}]}. Select up to 8 existing repository files needed for the current implementation step. Use exact paths from the supplied file list. You may revise/add/remove future model-owned file-edit steps. Never create branch, verification, test-running, CI, PR, approval, merge or deployment nodes." + (continuityBlock ? "\n\n" + continuityBlock : "") },
            { role: "user", content: JSON.stringify({ instruction: task.instruction, corrections: corrections(task), attachments: attachmentContext(task), currentStep: next, plan: current, branch, inheritedFiles: (Array.isArray(task.inheritDiff) ? task.inheritDiff : []).map((d) => ({ path: d.path, status: d.status })), associatedPr: task.boundPr || task.inheritPr || null, repositoryFiles: files }) },
          ]));
          const readPaths = Array.isArray(discovery.readPaths) ? discovery.readPaths.slice(0, 8) : [];
          authorizeTask(task, "github:read");
          await assertInstallationAccess(env, task);
          let context;
          try {
            context = await readRepositoryFiles(env, task.repo, branchHead.commit.sha, readPaths, { task });
          } catch (readErr) {
            if (isFileNotFoundError(readErr)) {
              const m = String(readErr?.message || "").match(/file_not_found:(.+)$/); const missingPath = m ? m[1] : (readPaths[0] || "");
              const located = await locateFileAcrossCandidates(env, task.repo, missingPath, { task }, {
                currentBranch: branch,
                parentBranch: task.inheritBranch || task.boundBranch || null,
                parentPr: task.inheritPr || task.boundPr || null,
                preferredPrNumber: task.preferredPrNumber || task.boundPr?.number || task.inheritPr?.number || null,
              });
              if (located.found) {
                const targetNote = located.pr?.number ? "（PR #" + located.pr.number + "，分支「" + located.branch + "」）" : "（分支「" + located.branch + "」）";
                const notice = "已在" + targetNote + "自动定位到文件「" + missingPath + "」并自动切换执行。";
                await audit(env, task, "git.branch.auto_switched", { path: missingPath, fromBranch: branch, toBranch: located.branch, source: located.source, prNumber: located.pr?.number || null });
                const nextPatch = { branchSwitchNotice: notice, ...(located.branch !== "main" ? { branch: located.branch, headSha: located.headSha } : {}), ...(located.pr ? { boundPr: located.pr } : {}) };
                await save(env, task, "EXECUTING", nextPatch);
                if (located.branch !== "main") { branch = located.branch; branchHead = { commit: { sha: located.headSha } }; }
                context = [{ path: missingPath, content: located.content }];
              } else {
                const friendly = await describeMissingFile(env, task.repo, branch, missingPath, { task });
                throw new Error(friendly.message);
              }
            } else {
              throw readErr;
            }
          }
          const genMessages = () => [
            { role: "system", content: "Implement ONLY the named current step via concrete repository file changes. Return JSON {steps?:[{id,title}],patches:[{action:'create'|'patch'|'delete',path,content?,search?,replace?}],summary}. Existing files must be patched with exact unique search/replace using supplied source, or removed with action:'delete' (no search/replace/content needed). New files use create. Do not include branch/verification/PR/approval/deploy nodes. No secrets, no weakening CI/security. Every code file <=500 lines. Long-form prose (novels, papers, essays, long reports) must be written in full as .md file(s) on the task branch (split by chapter if very long); put only a concise summary plus the file path(s) in summary, never truncate or paste the full document into chat.\n\n" + LONGDOC_SYSTEM_RULES + (continuityBlock ? "\n\n" + continuityBlock : "") },
            { role: "user", content: JSON.stringify({ instruction: task.instruction, corrections: corrections(task), attachments: attachmentContext(task), currentStep: next, plan: task.steps.filter((s) => s.source === "model"), branch, inheritedFiles: (Array.isArray(task.inheritDiff) ? task.inheritDiff : []).map((d) => ({ path: d.path, status: d.status })), sourceFiles: context }) },
          ];
          const validPatches = (raw) => (Array.isArray(raw) ? raw : []).filter((p) => p && typeof p.path === "string" && p.path.trim()).slice(0, 20);
          for (let retry = 0; retry < 3; retry++) {
            const latest = await readTask(env, task);
            if (!latest || latest.status === "CANCELLED") throw new Error("task_cancelled");
            Object.assign(task, latest);
            authorizeTask(task, "provider:invoke");
            let rawGen = "";
            try {
              rawGen = await provider.complete(genMessages());
              output = parseModelJson(rawGen);
            } catch {
              if (rawGen && rawGen.trim().length >= 80 && !rawGen.trim().startsWith("{")) {
                await preservePartialProseOnJsonError({ env, task, branch, rawText: rawGen, reason: "step_json_parse_failed", getBranch, patchFiles, audit, save }).catch(() => {});
              }
              output = {};
            }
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
          patches = validPatches(output.patches);
          if (!patches.length) {
            await checkCancel(env, task);
            await audit(env, task, "task.step.empty_patches_retry", { stepId: next.id, previousProvider: provider.lastUsed || null });
            authorizeTask(task, "provider:invoke");
            let retryOutput = null;
            try {
              const retryText = await provider.complete([
                ...genMessages(),
                { role: "user", content: "上一次生成未返回有效文件修改补丁。请针对步骤「" + (next.title || next.id) + "」返回至少一条 patches 操作（create、patch 或 delete）。" },
              ], { switchProviderOrKey: true });
              retryOutput = parseModelJson(retryText);
            } catch {
              retryOutput = null;
            }
            const retryPatches = validPatches(retryOutput?.patches);
            if (retryPatches.length) {
              output = retryOutput;
              patches = retryPatches;
            }
          }
          if (!patches.length) {
            throw new Error("步骤「" + (next.title || next.id) + "」未生成任何代码或文件修改补丁（已切换供应商/钥匙重试一次仍为空，请补充更明确的目标文件或改动说明）");
          }
        }
        const intent = isDeleteTask ? "delete" : "auto";
        if (intent === "delete") {
          patches = patches.map((p) => (p.action === "delete" ? p : { action: "delete", path: p.path, message: p.message || "chore: delete " + p.path }));
        }
        await checkCancel(env, task);
        authorizeTask(task, "github:read");
        await assertInstallationAccess(env, task);
        const latest = await getBranch(env, task.repo, branch, { task });
        await audit(env, task, "git.patch.requested", { stepId: next.id, paths: patches.map((p) => p.path) });
        authorizeTask(task, "github:file:write");
        await assertInstallationAccess(env, task);
        const result = await patchFiles(env, task.repo, latest.commit.sha, branch, patches, { task }, {
          intent,
          onReconcile: async (ev) => {
            await audit(env, task, "git.action.reconciled", ev);
          },
        });
        totalChanges += result.changes.length;
        const completed = task.steps.map((s) => (s.id === next.id && s.source === "model" ? { ...s, status: "completed", evidence: { headSha: result.headSha, paths: result.changes.map((x) => x.path) } } : s));
        task.steps = completed;
        const priorDiff = task.diff || [];
        await audit(env, task, "task.step.completed", { stepId: next.id, headSha: result.headSha, paths: result.changes.map((x) => x.path) });
        const used = provider.lastUsed || task.modelUsed || null;
        const prevHist = Array.isArray(task.modelHistory) ? task.modelHistory : [];
        const nextHist = used && !prevHist.some((m) => m.provider === used.provider && m.model === used.model) ? [...prevHist, used] : prevHist;
        await save(env, task, "EXECUTING", { steps: completed, diff: [...priorDiff, ...result.changes], headSha: result.headSha, summary: output.summary || task.summary || "", modelUsed: used, modelHistory: nextHist, ...nextOpPatch(task, "task.step.completed") });
      }
      if (!totalChanges) throw new Error("task_produced_no_file_changes");
      if (task.steps.some((s) => s.source === "model" && s.status !== "completed")) throw new Error("model_plan_iteration_limit");
    }

    const verifyNode = task.steps.find((s) => s.id === "server-verification");
    let ci = task.ci || null;
    if (verifyNode?.status === "completed" && ci?.runUrl) {
      if (task.status === "EXECUTING") await save(env, task, "VERIFYING", { steps: task.steps, ci, ...nextOpPatch(task, "task.verifying") });
    } else {
      if (task.status !== "VERIFYING" || verifyNode?.status !== "in_progress") {
        await audit(env, task, "task.verification.started", { headSha: task.headSha });
        task.steps = task.steps.map((s) => (s.id === verifyNode.id ? { ...s, status: "in_progress" } : s));
        await save(env, task, "VERIFYING", { steps: task.steps });
      }
      authorizeTask(task, "github:checks:read");
      await assertInstallationAccess(env, task);
      ci = await waitForChecks(env, task.repo, task.headSha, { task });
      const verify = { ...task.steps.find((s) => s.id === "server-verification"), status: "completed", evidence: { headSha: task.headSha, runUrl: ci.runUrl, conclusion: "success" } };
      task.steps = task.steps.map((s) => (s.id === verify.id ? verify : s));
      await audit(env, task, "task.verification.passed", { headSha: task.headSha, runId: ci.runId, runUrl: ci.runUrl, conclusion: "success" });
      await save(env, task, "VERIFYING", { steps: task.steps, ci, ...nextOpPatch(task, "task.verification.passed") });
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
      await assertInstallationAccess(env, task);
      pr = await createPullRequest(
        env,
        task.repo,
        branch,
        "[V2 Task] " + task.instruction.slice(0, 72),
        "Task: " + task.taskId + "\n\nSummary: " + (task.summary || "Repository changes prepared.") + "\n\nHead SHA: " + task.headSha + "\n\nCI: " + ci.runUrl + "\n\nScreenshots:\n" + (artifacts || "Screenshot artifact missing.") + "\n\nStatus: awaiting_approval. Not merged. Not deployed.",
        "main",
        { task }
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
        await assertInstallationAccess(env, task);
        const merged = await mergePullRequest(env, task.repo, pr.number, {
          sha: task.headSha,
          mergeMethod: "squash",
          commitTitle: "[V2 Task] " + String(task.instruction || ("PR #" + pr.number)).slice(0, 72),
        }, { task });
        const at = new Date().toISOString();
        const approvalDone = { ...task.steps.find((s) => s.id === "server-approval"), status: "completed", evidence: { autoMerged: true, mode: "auto_merge_docs", at, prNumber: pr.number, mergeSha: merged.sha } };
        task.steps = task.steps.map((s) => (s.id === prStep.id ? prStep : s.id === approvalDone.id ? approvalDone : s));
        const mergePayload = { prNumber: pr.number, url: pr.html_url, branch, headSha: task.headSha, mergeSha: merged.sha, autoMerged: true, needsDeploy: false };
        authorizeTask(task, "audit:append");
        authorizeTask(task, "task:advance");
        await persistTerminalAuditOrPartial({
          env,
          task,
          events: [{ type: "git.pr.merged", payload: mergePayload }],
          patch: {
            steps: task.steps, pr: { number: pr.number, url: pr.html_url, merged: true, mergeSha: merged.sha }, ci,
            approvedAt: at, approvedBy: "policy:auto_merge_docs", mergedAt: at, mergeSha: merged.sha, needsDeploy: false, autoMerged: true,
          },
          sideEffect: "pr_merge",
          completeOp: "task.delivered",
          partialOp: "git.pr.merge.audit_partial",
          partialMessage: "PR 已自动合并但终态审计写入失败。",
        });
        return;
      } catch (mergeErr) {
        await audit(env, task, "git.pr.auto_merge_failed", { prNumber: pr.number, error: mergeErr instanceof Error ? mergeErr.message : String(mergeErr) });
      }
    }
    const approval = { ...task.steps.find((s) => s.id === "server-approval"), status: "in_progress" };
    task.steps = task.steps.map((s) => (s.id === prStep.id ? prStep : s.id === approval.id ? approval : s));
    await audit(env, task, "task.awaiting_approval", { prNumber: pr.number, url: pr.html_url, branch, headSha: task.headSha, runId: ci.runId, runUrl: ci.runUrl });
    await save(env, task, "AWAITING_APPROVAL", { steps: task.steps, pr: { number: pr.number, url: pr.html_url }, ci, ...nextOpPatch(task, "task.awaiting_approval") });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    if (rawMessage === "task_cancelled") return;
    const { machineCode, humanMessage } = humanizeToolError(rawMessage, { repo: task?.repo, branch: task?.branch });
    try {
      const latest = await readTask(env, task);
      if (latest && !RESUME_STOP_STATES.has(latest.status)) {
        await audit(env, latest, "task.failed", { error: rawMessage, machineCode, humanMessage });
        const steps = latest.steps.map((s) => (s.status === "in_progress" ? { ...s, status: "failed", error: humanMessage } : s));
        await save(env, latest, "FAILED", { error: humanMessage, steps, ...nextOpPatch(latest, "task.failed") });
      }
    } catch { /* Preserve original failure; fail closed. */ }
  }
}
