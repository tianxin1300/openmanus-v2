import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

// P0: privileged workspace-runner steps (patch verification, sandbox
// policy, collect, sanitize, stage) must execute scripts checked out
// from main outside the workspace. Sandbox commands have write access
// to the workspace, so any step running $WORKSPACE/scripts/runner-*
// would let task-branch content tamper with collection, redaction, and
// secret exclusion before those steps run as the runner user.

const read = (path) => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const workflow = read(".github/workflows/workspace-runner.yml");
const TRUSTED_SCRIPTS = [
  "runner-collect-results.mjs",
  "runner-execute-sandbox.mjs",
  "runner-log-policy.mjs",
  "runner-stage-workspace.sh",
  "runner-verify-patch-blob.sh",
];

test("Workspace Runner checks out trusted scripts from main and installs them outside the workspace", () => {
  const checkoutAt = workflow.indexOf("Checkout trusted runner scripts from main");
  const installAt = workflow.indexOf("Install trusted runner scripts outside the workspace");
  const taskCheckoutAt = workflow.indexOf("Checkout task branch");
  assert.ok(checkoutAt >= 0 && installAt > checkoutAt && taskCheckoutAt > installAt);
  const trustedCheckout = workflow.slice(checkoutAt, installAt);
  assert.match(trustedCheckout, /uses: actions\/checkout@v4/);
  assert.match(trustedCheckout, /ref: main/);
  assert.match(trustedCheckout, /path: \.trusted-runner-main/);
  assert.match(trustedCheckout, /persist-credentials: false/);
  for (const script of TRUSTED_SCRIPTS) {
    assert.ok(trustedCheckout.includes("scripts/" + script), "sparse checkout missing " + script);
  }
  const install = workflow.slice(installAt, taskCheckoutAt);
  assert.match(install, /TRUSTED_DIR="\$RUNNER_TEMP\/trusted-runner-scripts"/);
  assert.match(install, /trusted_runner_scripts_inside_workspace/);
  assert.match(install, /install -m 0444 "\.trusted-runner-main\/scripts\/\$script" "\$TRUSTED_DIR\/\$script"/);
  assert.match(install, /rm -rf \.trusted-runner-main/);
});

test("Workspace Runner privileged steps only execute trusted scripts outside the workspace", () => {
  // Every execution reference points at the trusted install directory.
  assert.match(workflow, /bash "\$RUNNER_TEMP\/trusted-runner-scripts\/runner-verify-patch-blob\.sh"/);
  assert.match(workflow, /exec node "\$TRUSTED_RUNNER_SCRIPTS\/runner-execute-sandbox\.mjs"/);
  assert.match(workflow, /"TRUSTED_RUNNER_SCRIPTS=\$RUNNER_TEMP\/trusted-runner-scripts"/);
  assert.match(workflow, /"\$RUNNER_TEMP\/trusted-runner-scripts\/runner-collect-results\.mjs"/);
  assert.match(workflow, /TRUSTED_RUNNER_SCRIPTS \+ "\/runner-log-policy\.mjs"/);
  assert.match(workflow, /bash "\$RUNNER_TEMP\/trusted-runner-scripts\/runner-stage-workspace\.sh"/);
  // No step executes a runner script from the task-branch checkout:
  // not via $WORKSPACE_DIR/$GITHUB_WORKSPACE, not via a relative
  // scripts/ path, and not via a relative ESM import.
  assert.doesNotMatch(workflow, /(?:bash|node)[^\n]*(?:\$WORKSPACE_DIR|\$GITHUB_WORKSPACE)\/scripts\/runner-/);
  assert.doesNotMatch(workflow, /(?:bash|node)\s+"?(?:\.\/)?scripts\/runner-/);
  assert.doesNotMatch(workflow, /from\s+"\.\/scripts\/runner-/);
  // The old inline root-only secret reset is gone; exclusion lives in
  // the trusted stage script as the single source of truth.
  assert.doesNotMatch(workflow, /git reset -- \.env/);
});

test("Trusted workflow blob anchors match the workflow and runner scripts on disk", () => {
  const worker = read("integrations/my-github-mcp/worker.js");
  const gitBlobSha = (content) =>
    createHash("sha1").update("blob " + Buffer.byteLength(content) + "\0").update(content).digest("hex");
  const anchoredPaths = [
    ".github/workflows/workspace-runner.yml",
    ...TRUSTED_SCRIPTS.map((script) => "scripts/" + script),
  ];
  for (const path of anchoredPaths) {
    const anchor = worker.match(new RegExp('"' + path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '": "([0-9a-f]{40})"'));
    assert.ok(anchor, "missing trusted anchor for " + path);
    assert.equal(anchor[1], gitBlobSha(read(path)), "trusted anchor drifted for " + path);
  }
});
