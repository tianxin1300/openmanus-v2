function normLine(line, ignoreWhitespace) {
  return ignoreWhitespace ? line.replace(/\s+/g, " ").trim() : line;
}

export function splitLines(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  return text.split("\n");
}

export function computeDiffRows(beforeText, afterText, { ignoreWhitespace = false } = {}) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  if (!a.length && !b.length) return [];
  if (!a.length) {
    return b.map((text, idx) => ({ kind: "add", oldLine: null, newLine: idx + 1, text }));
  }
  if (!b.length) {
    return a.map((text, idx) => ({ kind: "del", oldLine: idx + 1, newLine: null, text }));
  }
  // Bound DP matrix size for huge files so browser stays instant
  if (a.length * b.length > 360000) {
    const rows = [];
    for (let i = 0; i < a.length; i++) rows.push({ kind: "del", oldLine: i + 1, newLine: null, text: a[i] });
    for (let j = 0; j < b.length; j++) rows.push({ kind: "add", oldLine: null, newLine: j + 1, text: b[j] });
    return rows;
  }
  const na = a.map((l) => normLine(l, ignoreWhitespace));
  const nb = b.map((l) => normLine(l, ignoreWhitespace));
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = na[i] === nb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (na[i] === nb[j]) {
      rows.push({ kind: "ctx", oldLine: i + 1, newLine: j + 1, text: b[j] });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ kind: "del", oldLine: i + 1, newLine: null, text: a[i] });
      i++;
    } else {
      rows.push({ kind: "add", oldLine: null, newLine: j + 1, text: b[j] });
      j++;
    }
  }
  while (i < m) { rows.push({ kind: "del", oldLine: i + 1, newLine: null, text: a[i] }); i++; }
  while (j < n) { rows.push({ kind: "add", oldLine: null, newLine: j + 1, text: b[j] }); j++; }
  return rows;
}

export function countRowStats(rows) {
  let additions = 0;
  let deletions = 0;
  for (const r of rows || []) {
    if (r.kind === "add") additions++;
    else if (r.kind === "del") deletions++;
  }
  return { additions, deletions };
}

export function buildDiffChunks(rows, { contextLines = 3, expandMap = new Map(), collapseAll = false, expandAll = false } = {}) {
  if (!Array.isArray(rows) || !rows.length) return [];
  if (expandAll) return [{ type: "lines", rows, startIdx: 0 }];
  if (collapseAll) {
    const hasChanges = rows.some((r) => r.kind !== "ctx");
    if (!hasChanges) {
      return [{ type: "fold", id: "fold-0", hiddenCount: rows.length, startIdx: 0, endIdx: rows.length, rows }];
    }
  }
  const visible = new Uint8Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].kind !== "ctx") {
      const from = Math.max(0, i - contextLines);
      const to = Math.min(rows.length - 1, i + contextLines);
      for (let k = from; k <= to; k++) visible[k] = 1;
    }
  }
  const chunks = [];
  let i = 0;
  while (i < rows.length) {
    if (visible[i]) {
      const start = i;
      while (i < rows.length && visible[i]) i++;
      chunks.push({ type: "lines", rows: rows.slice(start, i), startIdx: start });
      continue;
    }
    const start = i;
    while (i < rows.length && !visible[i]) i++;
    const end = i;
    const total = end - start;
    const foldId = "fold-" + start + "-" + end;
    const extra = Math.max(0, Number(expandMap.get(foldId) || 0));
    if (total <= 3 || extra * 2 >= total) {
      chunks.push({ type: "lines", rows: rows.slice(start, end), startIdx: start });
    } else {
      const topEnd = start + extra;
      const botStart = end - extra;
      if (extra > 0) chunks.push({ type: "lines", rows: rows.slice(start, topEnd), startIdx: start });
      chunks.push({
        type: "fold",
        id: foldId,
        hiddenCount: botStart - topEnd,
        startIdx: topEnd,
        endIdx: botStart,
        expanded: extra,
      });
      if (extra > 0) chunks.push({ type: "lines", rows: rows.slice(botStart, end), startIdx: botStart });
    }
  }
  return chunks;
}

export function splitFilePath(fullPath) {
  const clean = String(fullPath || "");
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: clean };
  return { dir: clean.slice(0, idx), name: clean.slice(idx + 1) };
}

export function summarizeDiffFiles(files) {
  let additions = 0;
  let deletions = 0;
  const list = Array.isArray(files) ? files : [];
  const enriched = list.map((file) => {
    const rows = computeDiffRows(file?.before, file?.after);
    const stats = countRowStats(rows);
    const add = Number.isInteger(file?.additions) ? file.additions : stats.additions;
    const del = Number.isInteger(file?.deletions) ? file.deletions : stats.deletions;
    additions += add;
    deletions += del;
    return { ...file, additions: add, deletions: del };
  });
  return { count: enriched.length, additions, deletions, files: enriched };
}
