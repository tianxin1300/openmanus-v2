const UTF8_ENC = new TextEncoder();
export const MAX_SINGLE_WRITE_BYTES = 256 * 1024;
export const MAX_READ_RANGE_LINES = 400;
export const MAX_READ_RANGE_BYTES = 64 * 1024;
const SECRET_RE = /\bgh[pousr]_[A-Za-z0-9]{30,}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;

function fail(message) {
  throw new Error(message);
}

export function isProseMarkdownPath(path) {
  return /\.(?:md|markdown)$/i.test(String(path || ""));
}

export function splitUtf8Chunks(text, maxBytes = MAX_SINGLE_WRITE_BYTES) {
  const input = String(text ?? "");
  const limit = Math.max(16, Number(maxBytes) || MAX_SINGLE_WRITE_BYTES);
  if (UTF8_ENC.encode(input).byteLength <= limit) return [input];
  const chunks = [];
  let buf = "";
  let bytes = 0;
  for (const ch of input) {
    const cb = UTF8_ENC.encode(ch).byteLength;
    if (buf && bytes + cb > limit) {
      chunks.push(buf);
      buf = ch;
      bytes = cb;
    } else {
      buf += ch;
      bytes += cb;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

export function findUniqueSuffixAnchor(content, cursor, path) {
  for (let len = 64; len <= Math.min(cursor, 16384); len *= 2) {
    const tail = content.slice(cursor - len, cursor);
    if (content.split(tail).length - 1 === 1) return tail;
  }
  fail("chunk_anchor_not_unique:" + path);
}

export async function advanceBranch(adapter, expectedSha) {
  const next = await adapter.getBranchHead();
  if (!next || next === expectedSha) fail("github_mcp_write_did_not_advance_branch");
  return next;
}

export function sliceFileLineRange(content, startLine = 1, endLine = 200, maxBytes = MAX_READ_RANGE_BYTES) {
  const raw = String(content ?? "");
  const allLines = raw.length === 0 ? [] : raw.split(/\r?\n/);
  const totalLines = allLines.length;
  const start = Math.max(1, Math.floor(Number(startLine) || 1));
  const requestedEnd = Math.max(start, Math.floor(Number(endLine) || (start + 199)));
  const boundedEnd = Math.min(totalLines || 1, requestedEnd, start + MAX_READ_RANGE_LINES - 1);
  const selected = [];
  let bytes = 0;
  let byteTruncated = false;
  for (let lineNo = start; lineNo <= boundedEnd && lineNo <= totalLines; lineNo++) {
    const lineText = allLines[lineNo - 1];
    const lineBytes = UTF8_ENC.encode(lineText + "\n").byteLength;
    if (selected.length > 0 && bytes + lineBytes > maxBytes) {
      byteTruncated = true;
      break;
    }
    selected.push(lineText);
    bytes += lineBytes;
  }
  const actualEnd = selected.length ? start + selected.length - 1 : start - 1;
  const truncated = byteTruncated || actualEnd < requestedEnd && actualEnd < totalLines;
  return {
    content: selected.join("\n"),
    start_line: start,
    end_line: Math.max(start, actualEnd),
    line_count: selected.length,
    total_lines: totalLines,
    byte_length: bytes,
    truncated,
  };
}

export function isFileAlreadyExistsError(error) {
  const msg = String(error instanceof Error ? error.message : error || "");
  return /file_already_exists|already exists|sha wasn'?t supplied|\b422\b/i.test(msg);
}

export async function applyWorkspaceChanges(adapter, baseSha, patches, options = {}) {
  if (!Array.isArray(patches) || patches.length < 1 || patches.length > 20) {
    fail("patch_count_out_of_range");
  }
  const chunkBytes = Math.min(MAX_SINGLE_WRITE_BYTES, Number(options.chunkBytes) || MAX_SINGLE_WRITE_BYTES);
  const seen = new Set();
  const changes = [];
  let expectedSha = baseSha;
  for (const patch of patches) {
    adapter.validatePath(patch.path);
    if (seen.has(patch.path)) fail("duplicate_patch_path:" + patch.path);
    seen.add(patch.path);
    const currentSha = await adapter.getBranchHead();
    if (currentSha !== expectedSha) fail("branch_head_conflict:" + adapter.branch);
    let before = "";
    let reconciledStatus = null;
    let reconciledFrom = null;
    if (patch.action !== "create") {
      before = await adapter.readFile(patch.path);
    }
    if (patch.action === "create") {
      if (typeof patch.content !== "string") fail("patch_content_required:" + patch.path);
      const chunks = splitUtf8Chunks(patch.content, chunkBytes);
      try {
        await adapter.createFile(patch.path, chunks[0], patch.message || "feat: implement task file change");
        expectedSha = await advanceBranch(adapter, expectedSha);
        let written = chunks[0];
        for (let i = 1; i < chunks.length; i++) {
          const anchor = findUniqueSuffixAnchor(written, written.length, patch.path);
          await adapter.patchFile(patch.path, anchor, anchor + chunks[i], "feat: append chunk " + (i + 1) + "/" + chunks.length);
          expectedSha = await advanceBranch(adapter, expectedSha);
          written += chunks[i];
        }
      } catch (createErr) {
        if (!isFileAlreadyExistsError(createErr)) throw createErr;
        const intent = patch.intent || options.intent || "auto";
        const machineCode = createErr instanceof Error ? createErr.message : String(createErr);
        try { before = await adapter.readFile(patch.path); } catch { before = ""; }
        if (intent === "delete") {
          await adapter.deleteFile(patch.path, patch.message || "chore: delete existing file per intent");
          expectedSha = await advanceBranch(adapter, expectedSha);
          if (typeof options.onReconcile === "function") {
            await options.onReconcile({ path: patch.path, from: "create", to: "delete", machineCode });
          }
          const truncated = before.length > 18000;
          changes.push({
            path: patch.path,
            status: "deleted",
            reconciledFrom: "create_to_delete",
            before: before.slice(0, 18000),
            after: "",
            ...(truncated ? { truncated: true } : {}),
          });
          continue;
        }
        if (before.length > 0) {
          await adapter.patchFile(patch.path, before, chunks[0], patch.message || "feat: update existing file");
          expectedSha = await advanceBranch(adapter, expectedSha);
          let written = chunks[0];
          for (let i = 1; i < chunks.length; i++) {
            const anchor = findUniqueSuffixAnchor(written, written.length, patch.path);
            await adapter.patchFile(patch.path, anchor, anchor + chunks[i], "feat: append chunk " + (i + 1) + "/" + chunks.length);
            expectedSha = await advanceBranch(adapter, expectedSha);
            written += chunks[i];
          }
        } else {
          await adapter.deleteFile(patch.path, "chore: replace existing empty file");
          expectedSha = await advanceBranch(adapter, expectedSha);
          await adapter.createFile(patch.path, chunks[0], patch.message || "feat: recreate existing file");
          expectedSha = await advanceBranch(adapter, expectedSha);
          let written = chunks[0];
          for (let i = 1; i < chunks.length; i++) {
            const anchor = findUniqueSuffixAnchor(written, written.length, patch.path);
            await adapter.patchFile(patch.path, anchor, anchor + chunks[i], "feat: append chunk " + (i + 1) + "/" + chunks.length);
            expectedSha = await advanceBranch(adapter, expectedSha);
            written += chunks[i];
          }
        }
        reconciledStatus = "modified";
        reconciledFrom = "create_to_update";
        if (typeof options.onReconcile === "function") {
          await options.onReconcile({ path: patch.path, from: "create", to: "update", machineCode });
        }
      }
    } else if (patch.action === "patch") {
      if (typeof patch.search !== "string" || !patch.search || typeof patch.replace !== "string") {
        fail("exact_search_and_replace_required:" + patch.path);
      }
      const count = before.split(patch.search).length - 1;
      if (count !== 1) fail("patch_match_count_" + count + ":" + patch.path);
      const chunks = splitUtf8Chunks(patch.replace, chunkBytes);
      await adapter.patchFile(patch.path, patch.search, chunks[0], patch.message || "feat: implement task file change");
      expectedSha = await advanceBranch(adapter, expectedSha);
      const matchAt = before.indexOf(patch.search);
      let written = before.slice(0, matchAt) + chunks[0] + before.slice(matchAt + patch.search.length);
      let cursor = matchAt + chunks[0].length;
      for (let i = 1; i < chunks.length; i++) {
        const anchor = findUniqueSuffixAnchor(written, cursor, patch.path);
        await adapter.patchFile(patch.path, anchor, anchor + chunks[i], "feat: append chunk " + (i + 1) + "/" + chunks.length);
        expectedSha = await advanceBranch(adapter, expectedSha);
        written = written.slice(0, cursor) + chunks[i] + written.slice(cursor);
        cursor += chunks[i].length;
      }
    } else if (patch.action === "delete") {
      await adapter.deleteFile(patch.path, patch.message || "chore: delete file per task");
      expectedSha = await advanceBranch(adapter, expectedSha);
      const truncated = before.length > 18000;
      changes.push({
        path: patch.path,
        status: "deleted",
        before: before.slice(0, 18000),
        after: "",
        ...(truncated ? { truncated: true } : {}),
      });
      continue;
    } else {
      fail("unsupported_patch_action");
    }
    const after = await adapter.readFile(patch.path);
    const lines = after ? after.split(/\r?\n/).length - (after.endsWith("\n") ? 1 : 0) : 0;
    if (!isProseMarkdownPath(patch.path) && lines > 500) {
      fail("file_line_limit_exceeded:" + patch.path + ":" + lines);
    }
    if (SECRET_RE.test(after)) fail("secret_pattern_detected:" + patch.path);
    const truncated = before.length > 18000 || after.length > 18000;
    changes.push({
      path: patch.path,
      status: reconciledStatus || (patch.action === "create" ? "added" : "modified"),
      ...(reconciledFrom ? { reconciledFrom } : {}),
      before: before.slice(0, 18000),
      after: after.slice(0, 18000),
      ...(truncated ? { truncated: true } : {}),
    });
  }
  return { headSha: expectedSha, changes };
}
