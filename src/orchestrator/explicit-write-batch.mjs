// Server-side materialization of an approved explicit write batch.
//
// The approval card is synthesized with zero model calls and zero repository
// writes: fileWrites only describe the new file. Only after the user
// approves does this module turn them into a new-file unified diff and
// upload it through the existing signed blob channel
// (blob_upload_start/append/finalize, bound to {user, task, repo}), yielding
// the patchBlobSha the existing workspace_exec execution chain applies
// before running the approved commands.
import { callGithubMcpTool } from "../tools/github.mjs";
import { validateExplicitFileWrites, validateModelFileWrites } from "./explicit-exec-intent.mjs";

export const EXPLICIT_WRITE_BATCH_SOURCE = "explicit_write_batch";

function parseToolObject(result) {
  if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = result?.content?.find((item) => item?.type === "text")?.text;
  if (typeof text === "string") {
    try { return JSON.parse(text); } catch { return { text }; }
  }
  return result ?? null;
}

function toolError(result, parsed) {
  if (result?.isError) return typeof parsed?.error === "string" && parsed.error ? parsed.error : "mcp_tool_error";
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.error === "string" && parsed.error) return parsed.error;
  return null;
}

// New-file unified diff for validated file writes (explicit template
// single-line, or model fileWrites multi-line). Every content line is
// one added line; a trailing newline is normalized in.
export function buildNewFilePatch(fileWrites) {
  const writes = validateExplicitFileWrites(fileWrites) || validateModelFileWrites(fileWrites);
  if (!writes) throw new Error("explicit_file_writes_invalid");
  return writes.map(({ path, content }) => {
    const body = content.endsWith("\n") || content === "" ? content : content + "\n";
    const lines = body === "" ? [] : body.slice(0, -1).split("\n");
    return [
      "diff --git a/" + path + " b/" + path,
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/" + path,
      "@@ -0,0 +" + lines.length + " @@",
      ...lines.map((line) => "+" + line),
      "",
    ].join("\n");
  }).join("");
}

// Best-effort existence precheck before synthesizing the approval card: a
// definitive get_file hit means the new-file patch could never apply, so
// the caller refuses synthesis in plain language instead of popping a card
// doomed to fail. Any error (404, MCP down, ...) is not proof of existence
// and never blocks the card — availability of the zero-model path wins, and
// the runner still rejects a patch whose file already exists.
export async function explicitFileAlreadyExists({ env, user, repo, task, branch, fileWrites, callTool = callGithubMcpTool }) {
  const writes = validateExplicitFileWrites(fileWrites);
  if (!writes) return false;
  try {
    const raw = await callTool(env, "get_file", { repo, path: writes[0].path, branch }, { user, task: { ...task, repo }, repo });
    const parsed = parseToolObject(raw);
    if (toolError(raw, parsed)) return false;
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && (typeof parsed.content === "string" || typeof parsed.sha === "string" || parsed.path === writes[0].path));
  } catch {
    return false;
  }
}

// Upload the patch through the signed blob channel and return its blob SHA.
// Scope carries {user, task, repo} exactly like an approved blob_upload_*
// MCP write, so signedMcpHeaders binds the upload to this conversation.
export async function uploadExplicitPatchBlob({ env, user, repo, task, fileWrites, callTool = callGithubMcpTool }) {
  const patch = buildNewFilePatch(fileWrites);
  const scope = { user, task: { ...task, repo }, repo };
  const call = async (name, args) => {
    let raw;
    try { raw = await callTool(env, name, args, scope); }
    catch (error) { throw new Error(name + "_failed:" + String(error?.message || error)); }
    const parsed = parseToolObject(raw);
    const error = toolError(raw, parsed);
    if (error) throw new Error(name + "_failed:" + error);
    return parsed;
  };
  const totalSize = new TextEncoder().encode(patch).byteLength;
  const started = await call("blob_upload_start", { repo, total_size: totalSize, purpose: "patch", encoding: "utf-8" });
  const uploadId = typeof started?.upload_id === "string" ? started.upload_id : "";
  if (!uploadId) throw new Error("blob_upload_start_missing_upload_id");
  // The patch is tiny (one validated line), but chunk anyway so the upload
  // shape stays identical to the general signed channel contract.
  let sequence = 0;
  for (let offset = 0; offset < patch.length; offset += 16000, sequence += 1) {
    await call("blob_upload_append", { repo, upload_id: uploadId, sequence, chunk: patch.slice(offset, offset + 16000) });
  }
  const finalized = await call("blob_upload_finalize", { repo, upload_id: uploadId });
  const sha = typeof finalized?.sha === "string" ? finalized.sha : "";
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("blob_upload_finalize_missing_sha");
  return sha;
}
