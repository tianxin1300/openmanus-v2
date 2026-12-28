import { callGithubMcpTool, listMcpToolSpecs } from "./github.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { humanToolLabel } from "../orchestrator/write-report.mjs";

// Secret/variable mutating tools are never exposed to chat models.
// direct_main_write is external-caller only: its approval credential is a
// short-lived grant whose plaintext the chat server never holds (only the
// MCP worker stores hashes), so it cannot be server-injected into a chat
// turn and the model must never be asked to supply it. The 79-tool MCP
// inventory and the external direct-bearer path are unchanged.
export const FORBIDDEN_CHAT_TOOLS = Object.freeze(new Set([
  "direct_main_write",
  "set_secret",
  "delete_secret",
  "set_variable",
  "delete_variable",
]));

// Write or side-effecting MCP tools must pass an explicit user approval gate before execution.
export const GATED_WRITE_TOOLS = Object.freeze(new Set([
  "close_pr",
  "merge_pr",
  "update_pr",
  "create_pr",
  "create_pr_review",
  "add_pr_comment",
  "close_issue",
  "update_issue",
  "create_issue",
  "add_issue_comment",
  "delete_branch",
  "create_branch",
  "delete_file",
  "create_file",
  "update_file",
  "patch_file",
  "batch_patch",
  "move_file",
  "update_ref",
  "create_tree",
  "create_commit",
  "create_blob",
  "blob_upload_start",
  "blob_upload_append",
  "blob_upload_finalize",
  "create_tag",
  "create_release",
  "dispatch_workflow",
  "cancel_run",
  "rerun_run",
  "rerun_failed_jobs",
]));

export const HIGH_IMPACT_WRITE_TOOLS = Object.freeze(new Set([
  "close_pr",
  "merge_pr",
  "delete_branch",
  "delete_file",
  "update_ref",
  "cancel_run",
]));

export function classifyMcpTool(name) {
  const toolName = String(name || "").trim();
  if (!toolName || FORBIDDEN_CHAT_TOOLS.has(toolName)) return "forbidden";
  if (GATED_WRITE_TOOLS.has(toolName)) return "write_gated";
  if (toolName === "codespaces_list" || /^(?:get|list|search|compare|download)_/i.test(toolName)) return "read";
  return "write_gated";
}

export function requiredCapabilityForTool(toolName) {
  const name = String(toolName || "").trim();
  if (name === "merge_pr" || name === "close_pr" || name === "update_pr") return "github:pr:merge";
  if (name === "create_pr") return "github:pr:create";
  if (name === "delete_branch" || name === "create_branch" || name === "update_ref") return "github:branch:create";
  if (["delete_file", "create_file", "update_file", "patch_file", "batch_patch", "move_file"].includes(name)) return "github:file:write";
  if (classifyMcpTool(name) === "read") return "github:read";
  return "task:approve";
}

export function parseMcpToolObject(result) {
  if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = result?.content?.find((item) => item?.type === "text")?.text;
  if (typeof text === "string") {
    try { return JSON.parse(text); } catch { return { text }; }
  }
  return result ?? null;
}

export function summarizeToolPayload(payload, maxLen = 600) {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload ?? null);
  return String(raw || "").slice(0, maxLen);
}

const REQUIRED_WORKSPACE_MCP_TOOLS = Object.freeze(["get_branch", "get_file", "get_file_range", "get_commit", "get_tree", "create_branch", "update_file", "patch_file", "delete_file", "dispatch_workflow", "list_runs", "get_run", "list_run_jobs", "get_job_logs", "cancel_run"]);

export async function mountMcpTools(env, { listSpecs = listMcpToolSpecs } = {}) {
  try {
    const rawSpecs = await listSpecs(env);
    if (!Array.isArray(rawSpecs) || !rawSpecs.length) {
      return {
        ok: false,
        mounted: false,
        tools: [],
        toolMap: new Map(),
        error: "mcp_tools_empty",
        message: "GitHub MCP 工具清单为空，当前未挂载可调用工具，无法执行仓库查询、PR 操作或命令。",
      };
    }
    const advertisedNames = rawSpecs.map((item) => String(item?.name || "").trim()).filter(Boolean);
    const nameCounts = new Map();
    for (const name of advertisedNames) nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    const diagnostics = {
      advertisedCount: advertisedNames.length,
      duplicateTools: [...nameCounts].filter(([, count]) => count > 1).map(([name]) => name).sort(),
      filteredTools: advertisedNames.filter((name) => classifyMcpTool(name) === "forbidden").sort(),
      missingRequired: REQUIRED_WORKSPACE_MCP_TOOLS.filter((name) => !nameCounts.has(name)),
    };
    const tools = [];
    const toolMap = new Map();
    for (const raw of rawSpecs) {
      const name = String(raw?.name || "").trim();
      const access = classifyMcpTool(name);
      if (!name || access === "forbidden" || toolMap.has(name)) continue;
      const spec = {
        name,
        description: name === "dispatch_workflow"
          ? "Dispatch only workspace-runner.yml from main via the controlled Relay (approval required). Deploy/rollback workflows are not reachable from the model tool surface."
          : String(raw?.description || "").slice(0, 320),
        inputSchema: name === "dispatch_workflow"
          ? { type: "object", properties: { repo: { type: "string" }, target_workflow: { type: "string", enum: ["workspace-runner.yml"] }, target_ref: { type: "string", enum: ["main"] }, target_inputs: { type: "object" }, request_id: { type: "string", pattern: "^mcp-[0-9a-f]{48}$" } }, required: ["target_workflow", "target_ref", "target_inputs"], additionalProperties: false }
          : raw?.inputSchema && typeof raw.inputSchema === "object"
            ? raw.inputSchema
            : { type: "object", properties: {} },
        access,
        highImpact: HIGH_IMPACT_WRITE_TOOLS.has(name),
      };
      tools.push(spec);
      toolMap.set(name, spec);
    }
    if (!tools.length) {
      return {
        ok: false,
        mounted: false,
        tools: [],
        toolMap: new Map(),
        error: "mcp_tools_all_filtered",
        message: "GitHub MCP 未返回任何允许挂载到对话工作间的工具，当前工具未挂载。",
      };
    }
    diagnostics.mountedCount = tools.length;
    diagnostics.availableRequired = REQUIRED_WORKSPACE_MCP_TOOLS.filter((name) => toolMap.has(name));
    return { ok: true, mounted: true, tools, toolMap, diagnostics, error: null, message: "" };
  } catch (err) {
    const safeError = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 200);
    return {
      ok: false,
      mounted: false,
      tools: [],
      toolMap: new Map(),
      error: "mcp_tools_list_failed",
      detail: safeError,
      message: "GitHub 工具清单暂时拉取失败，工具未挂载；请稍后再发一次。在恢复挂载前不会执行仓库或 PR 操作。",
    };
  }
}

// The single workspace_exec schema definition. The model-mounted spec, the
// executor limits (command-policy: 1-20 commands, 512 chars each) and the
// approval path all derive from this shape; there is no second declaration.
export function buildTerminalToolSpec() {
  return {
    name: "workspace_exec",
    description: "Run allowlisted commands in the workspace and stream output to the terminal panel. When the user explicitly asks to run a command, call this with exactly that command in this turn, even if asked before; never answer from memory. Otherwise prefer direct read tools for branch/log/file queries. Read-only batches run without approval; mutating batches, deployment commands, and any batch with patch_blob_sha open an approval card showing every command. To create/write files in a batch, put them in fileWrites [{path, content}] in this same call with commands [\"git status\"] — never use shell redirection, echo/printf > file, python or node inline scripts to write files, and never git add/commit/push/checkout: branch creation, staging, commit and SHA reporting are server steps after approval.",
    inputSchema: {
      type: "object",
      properties: {
        commands: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 512 },
          minItems: 1,
          maxItems: 20,
          description: "Allowlisted commands to run sequentially (1-20, each at most 512 characters).",
        },
        fileWrites: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              path: { type: "string", minLength: 1, maxLength: 200, description: "Relative file path to create." },
              content: { type: "string", maxLength: 20000, description: "Full file content." },
            },
            required: ["path", "content"],
            additionalProperties: false,
          },
          description: "Files to create in this batch before commands run. Requires approval; branch is server-generated.",
        },
        patch_blob_sha: { type: "string", pattern: "^[0-9a-f]{40}$", description: "Optional Git blob SHA-1 for a verified patch applied before the commands run. Requires approval." },
        timeout_ms: { type: "integer", minimum: 1000, maximum: 300000, description: "Per-command timeout in milliseconds (1000-300000, default 120000)." },
      },
      required: ["commands"],
      additionalProperties: false,
    },
    access: "workspace_exec",
    highImpact: false,
  };
}

export function normalizePrArgs(toolName, args = {}, defaultRepo = "") {
  const clean = args && typeof args === "object" ? { ...args } : {};
  if (!clean.repo && defaultRepo) clean.repo = defaultRepo;
  if (["get_pr", "get_pr_diff", "list_pr_files", "list_pr_reviews", "close_pr", "merge_pr", "update_pr", "add_pr_comment", "create_pr_review"].includes(toolName)) {
    const prNum = Number(clean.pr_number ?? clean.pull_number ?? clean.number ?? 0);
    if (Number.isInteger(prNum) && prNum > 0) {
      clean.pr_number = prNum;
      delete clean.pull_number;
      delete clean.number;
    }
  }
  return clean;
}

export async function verifyMcpWriteReadback({ env, toolName, args, scope, callTool = callGithubMcpTool, execResult = null }) {
  const repo = String(args?.repo || "");
  if (toolName === "close_pr") {
    const prNumber = Number(args?.pr_number ?? args?.pull_number ?? 0);
    const readback = parseMcpToolObject(await callTool(env, "get_pr", { repo, pr_number: prNumber }, scope));
    const state = String(readback?.state || "").toLowerCase();
    const merged = Boolean(readback?.merged || readback?.merged_at);
    const verified = state === "closed" && !merged;
    return {
      verified,
      verifyTool: "get_pr",
      verifyArgs: { repo, pr_number: prNumber },
      data: readback,
      summary: verified
        ? "回读验证通过：PR #" + prNumber + " 当前状态为 closed（未合并）。"
        : "回读验证未通过：PR #" + prNumber + " 当前状态为 " + (state || "unknown") + "。",
    };
  }
  if (toolName === "merge_pr") {
    const prNumber = Number(args?.pr_number ?? args?.pull_number ?? 0);
    const readback = parseMcpToolObject(await callTool(env, "get_pr", { repo, pr_number: prNumber }, scope));
    const merged = Boolean(readback?.merged || readback?.merged_at);
    return {
      verified: merged,
      verifyTool: "get_pr",
      verifyArgs: { repo, pr_number: prNumber },
      data: readback,
      summary: merged
        ? "回读验证通过：PR #" + prNumber + " 已合并，提交 SHA：" + String(readback?.merge_commit_sha || "未取得完整 SHA") + "。"
        : "回读验证未通过：PR #" + prNumber + " 仍未处于 merged 状态。",
    };
  }
  // Branch/file writes read back before anyone may say 已执行
  // (13:13 retest: create_branch/batch_patch had no readback at all,
  // so a write to a nonexistent branch still rendered 已批准已执行).
  if (toolName === "create_branch" || toolName === "batch_patch") {
    const branch = String(args?.branch || "");
    const readback = parseMcpToolObject(await callTool(env, "get_branch", { repo, branch }, scope));
    const headSha = String(readback?.commit?.sha || "");
    const execObj = parseMcpToolObject(execResult);
    const expectedSha = String(execObj?.commit_sha || execObj?.head_sha || "");
    const verified = /^[0-9a-f]{40}$/i.test(headSha) && (!expectedSha || headSha === expectedSha);
    return {
      verified, verifyTool: "get_branch", verifyArgs: { repo, branch }, data: readback,
      summary: verified
        ? "回读验证通过：分支 " + branch + " 已存在，提交 SHA：" + headSha + "。"
        : "回读验证未通过：分支 " + branch + " 的最新提交与执行结果不一致（回读 " + (headSha || "无") + "）。",
    };
  }
  if (["create_file", "update_file", "patch_file", "move_file"].includes(toolName)) {
    const branch = String(args?.branch || "main");
    const path = String(toolName === "move_file" ? (args?.to_path || "") : (args?.path || ""));
    const raw = await callTool(env, "get_file", { repo, path, branch }, scope);
    const readback = parseMcpToolObject(raw);
    const text = typeof readback?.content === "string" ? readback.content
      : (raw?.content?.find((item) => item?.type === "text")?.text || "");
    const expected = toolName === "patch_file"
      ? [args?.replace].flat().filter((v) => typeof v === "string" && v)
      : (typeof args?.content === "string" && args.content ? [args.content] : []);
    const verified = Boolean(text) && expected.every((chunk) => text.includes(chunk.replace(/\n$/, "")) || text.replace(/\n$/, "") === chunk.replace(/\n$/, ""));
    return {
      verified, verifyTool: "get_file", verifyArgs: { repo, path, branch }, data: readback,
      summary: verified
        ? "回读验证通过：分支 " + branch + " 上的文件 " + path + " 已是写入后的内容。"
        : "回读验证未通过：分支 " + branch + " 上的文件 " + path + " 与写入内容不一致。",
    };
  }
  if (toolName === "delete_branch") {
    const branch = String(args?.branch || "");
    try {
      const readback = parseMcpToolObject(await callTool(env, "get_branch", { repo, branch }, scope));
      return {
        verified: false,
        verifyTool: "get_branch",
        verifyArgs: { repo, branch },
        data: readback,
        summary: "回读验证未通过：分支 " + branch + " 仍存在。",
      };
    } catch (err) {
      const msg = String(err?.message || "");
      const gone = /404|not[_ ]?found|branch_not_found/i.test(msg);
      return {
        verified: gone,
        verifyTool: "get_branch",
        verifyArgs: { repo, branch },
        data: { error: msg.slice(0, 200) },
        summary: gone ? "回读验证通过：分支 " + branch + " 已不存在。" : "回读验证失败：" + msg.slice(0, 120),
      };
    }
  }
  if (toolName === "delete_file") {
    const path = String(args?.path || "");
    const branch = String(args?.branch || "main");
    try {
      const readback = parseMcpToolObject(await callTool(env, "get_file", { repo, path, branch }, scope));
      return {
        verified: false,
        verifyTool: "get_file",
        verifyArgs: { repo, path, branch },
        data: readback,
        summary: "回读验证未通过：文件 " + path + " 仍存在。",
      };
    } catch (err) {
      const msg = String(err?.message || "");
      const gone = /404|not[_ ]?found/i.test(msg);
      return {
        verified: gone,
        verifyTool: "get_file",
        verifyArgs: { repo, path, branch },
        data: { error: msg.slice(0, 200) },
        summary: gone ? "回读验证通过：文件 " + path + " 已从 " + branch + " 删除。" : "回读验证失败：" + msg.slice(0, 120),
      };
    }
  }
  if (toolName === "update_ref") {
    const rawRef = String(args?.ref || "").trim();
    const ref = rawRef.startsWith("refs/") ? rawRef.slice(5) : rawRef;
    const expectedSha = String(args?.sha || "").trim().toLowerCase();
    const readback = parseMcpToolObject(await callTool(env, "get_ref", { repo, ref }, scope));
    const actualSha = String(readback?.object?.sha || readback?.sha || "").trim().toLowerCase();
    const verified = Boolean(expectedSha && actualSha && actualSha === expectedSha);
    return {
      verified,
      verifyTool: "get_ref",
      verifyArgs: { repo, ref },
      data: readback,
      summary: verified
        ? "回读验证通过：引用 " + ref + " 已指向提交 SHA：" + actualSha + "。"
        : "回读验证未通过：引用 " + ref + " 当前指向 " + (actualSha ? actualSha.slice(0, 8) : "unknown") + "（期望 " + (expectedSha ? expectedSha.slice(0, 8) : "missing") + "）。",
    };
  }
  if (toolName === "cancel_run") {
    const runId = Number(args?.run_id ?? 0);
    const readback = parseMcpToolObject(await callTool(env, "get_run", { repo, run_id: runId }, scope));
    const status = String(readback?.status || "").toLowerCase();
    const conclusion = String(readback?.conclusion || "").toLowerCase();
    const verified = status === "cancelled" || (status === "completed" && conclusion === "cancelled");
    return {
      verified,
      verifyTool: "get_run",
      verifyArgs: { repo, run_id: runId },
      data: readback,
      summary: verified
        ? "回读验证通过：Run #" + runId + " 已取消（" + status + (conclusion ? "/" + conclusion : "") + "）。"
        : "回读验证未通过：Run #" + runId + " 当前状态为 " + (status || "unknown") + (conclusion ? "/" + conclusion : "") + "。",
    };
  }
  return {
    verified: false,
    verifyTool: null,
    verifyArgs: null,
    unverifiedReason: "no_readback_implemented",
    data: null,
    summary: "已" + humanToolLabel(toolName) + "，但未回读（当前未实现该操作的自动回读校验）。",
  };
}

export function assertWriteCompletionEvidence({ toolName, execResult, verification }) {
  if (!execResult || execResult.isError) {
    return { ok: false, reason: "write_execution_missing_or_failed:" + toolName };
  }
  const readbackRequired = HIGH_IMPACT_WRITE_TOOLS.has(toolName)
    || ["create_branch", "create_file", "update_file", "patch_file", "batch_patch", "move_file"].includes(toolName);
  if (readbackRequired && !verification?.verified) {
    return { ok: false, reason: "write_readback_verification_failed:" + toolName };
  }
  return { ok: true };
}

export function formatMcpWriteApprovalQuestion({ toolName, args = {}, repo = "" }) {
  const targetRepo = args.repo || repo || "当前仓库";
  if (toolName === "close_pr") {
    const num = args.pr_number || args.pull_number || "?";
    return "即将执行写操作：关闭 " + targetRepo + " 的 PR #" + num + "（不合并、不删除分支）。请回复「批准」执行关闭并回读确认状态；回复「拒绝」或「取消」不会改动 PR。";
  }
  if (toolName === "merge_pr") {
    const num = args.pr_number || args.pull_number || "?";
    return "即将执行写操作：合并 " + targetRepo + " 的 PR #" + num + "。请回复「批准」执行合并并回读确认；回复「拒绝」或「取消」不会合并。";
  }
  if (toolName === "delete_branch") {
    return "即将执行写操作：删除 " + targetRepo + " 的分支「" + (args.branch || "") + "」。请回复「批准」执行并回读确认；回复「拒绝」或「取消」不会删除。";
  }
  if (toolName === "delete_file") {
    return "即将执行写操作：在 " + targetRepo + "（分支 " + (args.branch || "未指定") + "）删除文件「" + (args.path || "") + "」。请回复「批准」执行并回读确认；回复「拒绝」或「取消」不会删除。";
  }
  return "即将" + humanToolLabel(toolName) + "（仓库 " + targetRepo + "）。请回复「批准」后执行；回复「拒绝」或「取消」将中止此操作。";
}

export function looksLikeWriteClaim(text) {
  const s = String(text || "");
  return /(?:已|已经|成功|完成).{0,8}(?:关闭|关掉|合并|删除|删掉|移除|创建|修改|提交|执行)|PR\s*#?\d+\s*已(?:关闭|合并)/i.test(s);
}