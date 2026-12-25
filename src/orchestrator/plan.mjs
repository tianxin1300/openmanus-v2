const EXACT_DETERMINISTIC_IDS = new Set([
  "branch", "git-branch", "create-branch", "new-branch", "checkout-branch", "setup-branch",
  "prepare-branch", "init-branch", "switch-branch", "open-branch", "work-branch", "feature-branch",
  "branch-create", "branch-setup", "branch-creation", "server-branch",
  "verification", "verify", "server-verification", "ci", "run-ci", "check-ci", "ci-check",
  "wait-ci", "wait-for-ci", "wait-checks", "checks", "run-tests", "run-test", "execute-tests",
  "test-run", "verify-tests", "verify-build", "verify-changes", "lint-check", "smoke-check",
  "pr", "pull-request", "server-pr", "create-pr", "open-pr", "submit-pr", "make-pr", "raise-pr",
  "create-pull-request", "open-pull-request", "submit-pull-request", "merge", "merge-pr",
  "merge-pull-request", "auto-merge",
  "approval", "awaiting-approval", "await-approval", "wait-approval", "wait-for-approval",
  "request-approval", "user-approval", "manual-approval", "human-approval", "server-approval",
  "deploy", "deployment", "server-deploy", "deploy-worker", "deploy-prod", "deploy-production",
  "publish", "release", "cloudflare-deploy", "worker-deploy", "trigger-deploy", "wait-deploy",
]);

const FILE_EDIT_HINT_ID = /(^|-)(add|write|edit|update|modify|patch|fix|refactor|remove|delete|implement)-(.*)(test|tests|spec|doc|docs|readme|template|workflow|config|script|ui|page|css|html|component|module|handler|route|api)/;
const FILE_EDIT_HINT_TITLE = /(\.(md|mjs|js|ts|css|html|json|toml|yml|yaml)|文档|模板|脚本|配置|界面|组件|代码|文件|新增.*测试|补充.*测试|编写.*测试|修复.*测试|更新.*测试)/i;

const DETERMINISTIC_TITLE_PATTERNS = [
  /^(创建|新建|切出|切换|建立|准备|初始化).{0,6}(工作)?(分支|branch)$/i,
  /^(create|checkout|setup|prepare|init|open|make)\s+(a\s+|new\s+|work\s+)?branch$/i,
  /^(服务端|运行|执行|进行|等待|检查)?\s*(验证|测试|ci|构建检查|静态检查)$/i,
  /^(run|execute|wait\s+for|check)\s+(tests?|ci|verification|checks?|build)$/i,
  /^(创建|发起|提交|打开|新建|合并).{0,8}(pr|pull\s*request)$/i,
  /^(create|open|submit|raise|merge)\s+(a\s+)?(pr|pull\s*request)$/i,
  /^(等待|请求|人工|用户).{0,6}(审批|批准|确认)$/i,
  /^(wait\s+for|await|request|pending)\s+approval$/i,
  /^(触发|执行|进行)?(自动)?(部署|发布|上线)(worker|到\s*cloudflare|生产|线上)?$/i,
  /^(deploy|publish|release)(\s+(worker|to\s+cloudflare|prod|production))?$/i,
];

function normalizeStepId(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 48)
    .replace(/[._-]+$/g, "");
}

const TERM_ZH = [
  [/pull\s*requests?/gi, "合并请求"],
  [/\bPRs?\b/gi, "合并请求"],
  [/\bCI\/CD\b/gi, "持续集成流程"],
  [/\bCI\b/gi, "自动检查"],
  [/\bAPIs?\b/gi, "接口"],
  [/\bUI\b/gi, "界面"],
  [/\bUX\b/gi, "交互体验"],
  [/\bREADME\b/gi, "说明文档"],
  [/\bdocs?\b/gi, "文档"],
  [/\btests?\b/gi, "测试"],
  [/\bbranch\b/gi, "分支"],
  [/\bdeploy(ment)?\b/gi, "部署"],
  [/\bmerge\b/gi, "合并"],
  [/\bdiff\b/gi, "差异"],
  [/\bconfig\b/gi, "配置"],
  [/\bSSE\b/gi, "事件流"],
  [/\bJSON\b/gi, "数据结构"],
];

export function normalizePureChineseTitle(title, id = "") {
  let value = String(title || "").trim().slice(0, 120);
  for (const [re, zh] of TERM_ZH) value = value.replace(re, zh);
  value = value.replace(/[A-Za-z_][A-Za-z0-9_./:-]*/g, " ").replace(/\s+/g, " ").replace(/^[·:：\-—\s]+|[·:：\-—\s]+$/g, "").trim();
  if (/[\u3400-\u9fff]/u.test(value)) return value;
  if (/(test|spec|check)/i.test(id)) return "补充并运行测试";
  if (/(doc|readme|guide)/i.test(id)) return "更新项目文档";
  if (/(api|route|handler|service)/i.test(id)) return "完善接口处理逻辑";
  if (/(ui|page|component|style|css)/i.test(id)) return "调整界面与交互";
  if (/(config|workflow|yaml|toml)/i.test(id)) return "更新项目配置";
  if (/(security|auth|policy|permission)/i.test(id)) return "完善权限与安全检查";
  return "完成当前代码改动";
}

function humanizeStepTitle(title, id) {
  return normalizePureChineseTitle(title, id);
}

function summarizeRawPlan(raw) {
  try {
    const text = JSON.stringify(raw);
    return (typeof text === "string" ? text : String(raw)).slice(0, 240);
  } catch {
    return String(raw).slice(0, 240);
  }
}

export function isDeterministicServerStep(rawId, rawTitle = "") {
  const rawNorm = String(rawId || "").trim().toLowerCase();
  const id = normalizeStepId(rawId || "");
  if (EXACT_DETERMINISTIC_IDS.has(rawNorm) || EXACT_DETERMINISTIC_IDS.has(id)) return true;
  const title = String(rawTitle || "").trim();
  if (FILE_EDIT_HINT_ID.test(id) || FILE_EDIT_HINT_TITLE.test(title)) return false;
  if (/^(create|new|checkout|setup|prepare|init|switch|open|make|git|work|feature|server)-branch(-|$)/.test(id)) return true;
  if (/^branch-(create|creation|setup|init|prepare)(-|$)/.test(id)) return true;
  if (/^(run|execute|wait|check|server)-(verify|verification|ci|checks?|tests?)(-|$)/.test(id)) return true;
  if (/^(verify|verification|ci)-(all|build|changes|checks?|tests?|run|status|pipeline)$/.test(id)) return true;
  if (/^(create|open|submit|make|raise|merge|server)-(pr|pull-request)(-|$)/.test(id)) return true;
  if (/^(pr|pull-request)-(create|open|submit|merge)(-|$)/.test(id)) return true;
  if (/^(wait|await|request|user|manual|human|pending|server)-(for-)?approval(-|$)/.test(id)) return true;
  if (/^approval-(wait|pending|gate|step)(-|$)/.test(id)) return true;
  if (/^(trigger|wait|auto|cloudflare|worker|server)-(deploy|deployment|publish|release)(-|$)/.test(id)) return true;
  if (/^(deploy|deployment)-(worker|prod|production|app|service|cloudflare)(-|$)/.test(id)) return true;
  return DETERMINISTIC_TITLE_PATTERNS.some((re) => re.test(title));
}

export function sanitizePlan(raw) {
  const input = Array.isArray(raw) ? raw : raw?.steps;
  if (!Array.isArray(input)) throw new Error("model_plan_must_be_array:" + summarizeRawPlan(raw));
  const seen = new Set();
  const steps = [];
  for (const item of input) {
    if (!item || typeof item.id !== "string" || typeof item.title !== "string") continue;
    const id = normalizeStepId(item.id);
    const title = humanizeStepTitle(item.title, id);
    if (!id || !title || seen.has(id) || isDeterministicServerStep(item.id, title)) continue;
    seen.add(id);
    steps.push({ id, title, status: "pending", source: "model" });
    if (steps.length === 10) break;
  }
  if (!steps.length) throw new Error("model_plan_has_no_usable_steps:" + summarizeRawPlan(raw));
  return steps;
}

export function serverSteps(modelSteps) {
  const steps = modelSteps.map((s) => ({ ...s, title: normalizePureChineseTitle(s.title, s.id), status: "pending", source: "model" }));
  return [
    { id: "server-branch", title: "创建工作分支", status: "pending", source: "server" },
    ...steps,
    { id: "server-verification", title: "服务端验证", status: "pending", source: "server" },
    { id: "server-pr", title: "创建合并请求", status: "pending", source: "server" },
    { id: "server-approval", title: "等待审批", status: "pending", source: "server" },
  ];
}

function splitServerSteps(current = []) {
  const lead = [];
  const tail = [];
  for (const step of current) {
    if (step?.source !== "server") continue;
    if (step.id === "server-branch") lead.push(step);
    else tail.push(step);
  }
  return { lead, tail };
}

export function mergeModelPlan(current, proposed) {
  const old = new Map(current.filter((s) => s.source === "model").map((s) => [s.id, s]));
  let next;
  try {
    next = sanitizePlan(proposed);
  } catch (err) {
    if (!String(err?.message || "").startsWith("model_plan_has_no_usable_steps:")) throw err;
    next = current
      .filter((s) => s.source === "model" && !isDeterministicServerStep(s.id, s.title))
      .map((s) => ({ ...s }));
  }
  const { lead, tail } = splitServerSteps(current);
  return [
    ...lead,
    ...next.map((s) => ({
      ...s,
      status: old.get(s.id)?.status === "completed" ? "completed" : old.get(s.id)?.status === "in_progress" ? "in_progress" : "pending",
    })),
    ...tail,
  ];
}

export function normalizeTaskSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const model = list.filter((s) => s?.source === "model" && !isDeterministicServerStep(s.id, s.title));
  const { lead, tail } = splitServerSteps(list);
  const safeModel = model.length
    ? model
    : [{ id: "apply-file-changes", title: "执行文件改动", status: "pending", source: "model" }];
  return [...lead, ...safeModel, ...tail];
}
