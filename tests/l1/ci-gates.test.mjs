import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  checkFrontendChurn,
  checkFrontendFreeze,
  checkPrFileList,
  checkSrcHardcodes,
  checkWranglerToml,
  parseApprovedFiles,
} from "../../scripts/check-ci-gates.mjs";

const REPO_ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..");

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function makeTempRepo(files) {
  const root = mkdtempSync(join(tmpdir(), "ci-gates-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

test("parseApprovedFiles extracts normalized list from fixed HTML comment block", () => {
  const missing = parseApprovedFiles("no block here");
  assert.equal(missing.found, false);
  assert.deepEqual(missing.files, []);

  const body = [
    "## Summary",
    "Mentions `<!-- APPROVED_FILES_START --> ... <!-- APPROVED_FILES_END -->` inline.",
    "<!-- APPROVED_FILES_START -->",
    "# comment line",
    "- `docs/PROJECT_MEMORY.md`",
    "- scripts/check-ci-gates.mjs",
    "* tests/l1/ci-gates.test.mjs",
    "scripts/check-ci-gates.mjs",
    "<!-- APPROVED_FILES_END -->",
  ].join("\n");
  const parsed = parseApprovedFiles(body);
  assert.equal(parsed.found, true);
  assert.deepEqual(parsed.files, [
    "docs/PROJECT_MEMORY.md",
    "scripts/check-ci-gates.mjs",
    "tests/l1/ci-gates.test.mjs",
  ]);
});

test("checkFrontendFreeze enforces frozen hashes, deletions, new files, and allowlist declarations", () => {
  const homeOrig = "export const home = true;\n";
  const appOrig = "export const app = 1;\n";
  const root = makeTempRepo({
    "frontend/js/home.mjs": homeOrig,
    "frontend/js/app.mjs": appOrig,
  });
  try {
    const baseline = {
      frozenFiles: {
        "frontend/js/home.mjs": sha256(homeOrig),
        "frontend/js/app.mjs": sha256(appOrig),
      },
      allowlist: {
        "frontend/js/app.mjs": { reason: "known deviation" },
      },
    };
    assert.deepEqual(checkFrontendFreeze({ repoRoot: root, baseline, changedFiles: [], approvedFiles: [] }), []);

    // Allowlisted file changed WITHOUT declaration fails
    const undeclared = checkFrontendFreeze({
      repoRoot: root,
      baseline,
      changedFiles: ["frontend/js/app.mjs"],
      approvedFiles: ["docs/PROJECT_MEMORY.md"],
    });
    assert.equal(undeclared.length, 1);
    assert.match(undeclared[0], /ALLOWLIST_UNDECLARED_CHANGE frontend\/js\/app\.mjs/);

    // Allowlisted file changed WITH declaration passes
    assert.deepEqual(checkFrontendFreeze({
      repoRoot: root,
      baseline,
      changedFiles: ["frontend/js/app.mjs"],
      approvedFiles: ["frontend/js/app.mjs"],
    }), []);

    // Modifying non-allowlisted frozen file fails
    writeFileSync(join(root, "frontend/js/home.mjs"), homeOrig + "// drift\n", "utf8");
    const modErrors = checkFrontendFreeze({ repoRoot: root, baseline });
    assert.equal(modErrors.length, 1);
    assert.match(modErrors[0], /FROZEN_MODIFIED frontend\/js\/home\.mjs/);

    // Restoring home.mjs and adding unapproved new frontend file fails
    writeFileSync(join(root, "frontend/js/home.mjs"), homeOrig, "utf8");
    writeFileSync(join(root, "frontend/js/extra.mjs"), "export {};\n", "utf8");
    const newErrors = checkFrontendFreeze({ repoRoot: root, baseline });
    assert.equal(newErrors.length, 1);
    assert.match(newErrors[0], /FROZEN_UNAPPROVED_NEW_FILE frontend\/js\/extra\.mjs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkPrFileList rejects missing block, empty block, and undeclared diff files", () => {
  const missing = checkPrFileList({ changedFiles: ["a.mjs"], prBody: "hello" });
  assert.match(missing[0], /PR_APPROVED_FILES_MISSING/);

  const empty = checkPrFileList({
    changedFiles: ["a.mjs"],
    prBody: "<!-- APPROVED_FILES_START -->\n# empty\n<!-- APPROVED_FILES_END -->",
  });
  assert.match(empty[0], /PR_APPROVED_FILES_EMPTY/);

  const body = "<!-- APPROVED_FILES_START -->\n- docs/PROJECT_MEMORY.md\n<!-- APPROVED_FILES_END -->";
  assert.deepEqual(checkPrFileList({ changedFiles: ["docs/PROJECT_MEMORY.md"], prBody: body }), []);

  const extra = checkPrFileList({ changedFiles: ["docs/PROJECT_MEMORY.md", "src/index.mjs"], prBody: body });
  assert.equal(extra.length, 1);
  assert.match(extra[0], /PR_FILE_NOT_APPROVED src\/index\.mjs/);
});

test("checkFrontendChurn fails when additions > 2x deletions and > 50 on frontend files only", () => {
  const rows = [
    { file: "frontend/js/home.mjs", additions: 50, deletions: 0, binary: false },
    { file: "frontend/js/menus.mjs", additions: 60, deletions: 30, binary: false },
    { file: "src/index.mjs", additions: 200, deletions: 0, binary: false },
    { file: "frontend/assets/a.png", additions: 0, deletions: 0, binary: true },
    { file: "frontend/js/app.mjs", additions: 51, deletions: 25, binary: false },
  ];
  const errors = checkFrontendChurn(rows);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /FRONTEND_CHURN_EXCEEDED frontend\/js\/app\.mjs: \+51 \/ -25/);
});

test("checkFrontendChurn exempts newly added frontend files but still limits existing files", () => {
  const rows = [
    { file: "frontend/js/new-panel.mjs", additions: 300, deletions: 0, binary: false },
    { file: "frontend/js/app.mjs", additions: 60, deletions: 0, binary: false },
  ];
  const errors = checkFrontendChurn(rows, ["frontend/js/new-panel.mjs"]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /FRONTEND_CHURN_EXCEEDED frontend\/js\/app\.mjs: \+60 \/ -0/);
  assert.equal(checkFrontendChurn(rows).length, 2);
});

test("checkSrcHardcodes catches account, repo, owner/repo, installation ID, and callback URL while honoring exact allowlist", () => {
  const root = makeTempRepo({
    "src/orchestrator/github-app.mjs": [
      `const GITHUB_APP_CALLBACK_URL = "https://openmanus-v2.tianxinyuan881.workers.dev/api/github/app/callback";`,
      `const rpc = "tools/list";`,
    ].join("\n"),
    "src/bad.mjs": [
      `const user = "tianxin1300";`,
      `const repo = "acme/demo-repo";`,
      `const installId = 193439823;`,
      `const cb = "https://openmanus-v2.example.workers.dev/cb";`,
      `const injected = "tianxin1300/other-repo";`,
    ].join("\n"),
  });
  try {
    const allowlist = {
      entries: [
        {
          file: "src/orchestrator/github-app.mjs",
          rule: "hardcoded-callback-url",
          match: `const GITHUB_APP_CALLBACK_URL = "https://openmanus-v2.tianxinyuan881.workers.dev/api/github/app/callback";`,
        },
      ],
    };
    const errors = checkSrcHardcodes({ repoRoot: root, allowlist });
    assert.ok(errors.some((e) => e.includes("src/bad.mjs:1 [hardcoded-account]")));
    assert.ok(errors.some((e) => e.includes("src/bad.mjs:2 [hardcoded-owner-repo]")));
    assert.ok(errors.some((e) => e.includes("src/bad.mjs:3 [hardcoded-installation-id]")));
    assert.ok(errors.some((e) => e.includes("src/bad.mjs:4 [hardcoded-callback-url]")));
    assert.ok(errors.some((e) => e.includes("src/bad.mjs:5 [hardcoded-owner-repo]")));
    assert.ok(!errors.some((e) => e.includes("src/orchestrator/github-app.mjs")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repository governance baseline and hardcode allowlist match approved contract", () => {
  const baseline = JSON.parse(readFileSync(join(REPO_ROOT, ".github/frontend-baseline-056fe8e1.json"), "utf8"));
  assert.equal(baseline.baselineCommit, "056fe8e1f46c93fa95aa7a8f29ede8805f4bd6f2");
  assert.equal(Object.keys(baseline.frozenFiles).length, 22);
  assert.deepEqual(Object.keys(baseline.allowlist).sort(), [
    "frontend/index.html",
    "frontend/js/api.mjs",
    "frontend/js/app.mjs",
    "frontend/js/approval-card.mjs",
    "frontend/js/assistant-stream.mjs",
    "frontend/js/conversation-cache.mjs",
    "frontend/js/conversation-switch.mjs",
    "frontend/js/file-viewer-menu.mjs",
    "frontend/js/file-viewer.mjs",
    "frontend/js/fixture.mjs",
    "frontend/js/history-hydrate.mjs",
    "frontend/js/i18n.mjs",
    "frontend/js/item-sheet.mjs",
    "frontend/js/messages.mjs",
    "frontend/js/progress.mjs",
    "frontend/js/send-queue.mjs",
    "frontend/js/summary-format.mjs",
    "frontend/js/task-actions.mjs",
    "frontend/js/task-panel.mjs",
    "frontend/js/task-stream.mjs",
    "frontend/js/tools-sheet.mjs",
    "frontend/styles/app.css",
    "frontend/styles/task-panel.css",
  ]);

  const allowlist = JSON.parse(readFileSync(join(REPO_ROOT, ".github/src-hardcode-allowlist.json"), "utf8"));
  assert.equal(allowlist.entries.length, 9);
  const debt = allowlist.entries.filter((e) => e.status === "single_user_debt");
  assert.equal(debt.length, 0);
  assert.ok(allowlist.entries.every((e) => e.reason && e.remediation));

  // Verify real repository passes freeze and src hardcode gates right now.
  assert.deepEqual(checkFrontendFreeze({ repoRoot: REPO_ROOT, baseline }), []);
  assert.deepEqual(checkSrcHardcodes({ repoRoot: REPO_ROOT, allowlist }), []);
});

test("checkWranglerToml parses wrangler.toml strictly and rejects duplicate [vars] tables or keys", () => {
  const dupSection = [
    'name = "demo"',
    "[vars]",
    'A = "1"',
    "[version_metadata]",
    'binding = "CF_VERSION_METADATA"',
    "[vars]",
    'B = "2"',
  ].join("\n");
  const dupSectionErrors = checkWranglerToml({ content: dupSection });
  assert.equal(dupSectionErrors.length, 1);
  assert.match(dupSectionErrors[0], /WRANGLER_TOML_INVALID:.*Cannot declare \('vars',\) twice/);

  const dupKey = ['name = "demo"', "[vars]", 'A = "1"', 'A = "2"'].join("\n");
  const dupKeyErrors = checkWranglerToml({ content: dupKey });
  assert.equal(dupKeyErrors.length, 1);
  assert.match(dupKeyErrors[0], /WRANGLER_TOML_INVALID:.*Cannot overwrite a value/);

  assert.deepEqual(checkWranglerToml({ repoRoot: REPO_ROOT }), []);
});
