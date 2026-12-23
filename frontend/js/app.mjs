import { api } from "./api.mjs";
import { isTerminalStatus, renderIdleProgress, renderProgress } from "./progress.mjs";
import { showDiff } from "./diff.mjs";

const $ = (s) => document.querySelector(s);
const conversation = $("#conversation");
const panel = $("#progress-panel");
const input = $("#message");
const sendBtn = $("#send");
const composerHint = $("#composer-hint");
const approveBtn = $("#approve-task");
const approveCancelBtn = $("#approve-cancel");
const deployBtn = $("#deploy-task");

let currentTask = null;
let expanded = false;
let sending = false;
let confirmApproveArmed = false;
let pollController = null;
const notifiedStates = new Set();

function bubble(role, content) {
  $(".welcome")?.remove();
  const el = document.createElement("div");
  el.className = "bubble " + role;
  el.textContent = content;
  conversation.append(el);
  conversation.scrollTop = conversation.scrollHeight;
}

function repo() {
  return $("#repo").value.trim();
}

function syncComposerMode() {
  const active = Boolean(currentTask && !isTerminalStatus(currentTask.status));
  if (active) {
    input.placeholder = "任务运行中，发送消息可直接补充或纠偏…";
    composerHint.textContent = "纠偏模式 · 当前任务运行中，可直接补充指令";
  } else {
    input.placeholder = "发送消息，或描述要完成的代码任务…";
    composerHint.textContent = "Enter 发送 · Shift + Enter 换行";
  }
}

function resetApproveArm() {
  confirmApproveArmed = false;
  approveBtn.textContent = "批准此 PR";
  approveBtn.classList.remove("armed");
  approveCancelBtn.hidden = true;
}

function notifyTransition(task) {
  if (!task?.taskId || !task.status) return;
  const key = task.taskId + ":" + task.status + ":" + (task.approvedAt ? "approved" : "");
  if (notifiedStates.has(key)) return;
  if (task.status === "AWAITING_APPROVAL" && !task.approvedAt) {
    notifiedStates.add(key);
    const prUrl = task.pr?.url || task.prUrl || "";
    const ciUrl = task.ci?.runUrl || "";
    const lines = ["任务已完成修改与验证，当前等待审批。"];
    if (prUrl) lines.push("PR：" + prUrl);
    if (ciUrl) lines.push("CI：" + ciUrl);
    bubble("assistant", lines.join("\n"));
  } else if (task.status === "DELIVERED" && task.mergeSha) {
    notifiedStates.add(key);
    const prText = task.pr?.number ? "PR #" + task.pr.number : "PR";
    const lines = [prText + " 已合并，合并 SHA：" + task.mergeSha];
    lines.push(
      task.needsDeploy
        ? "提示：此次合并涉及 V2 自身代码，需要单独部署新版本才能生效。可点击下方「申请部署」按钮或直接发送部署指令。"
        : "此次仅为文档变更，无需部署。"
    );
    bubble("assistant", lines.join("\n"));
  } else if (["FAILED", "BLOCKED", "TIMED_OUT"].includes(task.status)) {
    notifiedStates.add(key);
    bubble("assistant", "任务终止（" + task.status + "）：" + (task.error || "未知错误"));
  } else if (task.status === "CANCELLED") {
    notifiedStates.add(key);
    bubble("assistant", "任务已取消。");
  }
}

function paint(task, { notify = false } = {}) {
  currentTask = task;
  if (!task) {
    renderIdleProgress(panel);
  } else {
    renderProgress(panel, task, expanded);
    if (notify) notifyTransition(task);
  }
  syncComposerMode();
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

async function poll(id, repository) {
  pollController?.abort();
  const controller = new AbortController();
  pollController = controller;
  let errors = 0;
  while (!controller.signal.aborted) {
    try {
      const task = await api.task(id, repository);
      errors = 0;
      paint(task, { notify: true });
      if (isTerminalStatus(task.status)) break;
    } catch (error) {
      errors += 1;
      if (errors >= 3) {
        bubble("assistant", "状态读取失败：" + error.message);
        break;
      }
    }
    await sleep(1600, controller.signal);
  }
}

$("#composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sending) return;
  const message = input.value.trim();
  if (!message) return;
  sending = true;
  sendBtn.disabled = true;
  input.value = "";
  bubble("user", message);
  const active = Boolean(currentTask && !isTerminalStatus(currentTask.status));
  const currentRepo = repo();
  try {
    const result = await api.chat(message, currentRepo, active ? currentTask.taskId : null);
    if (result.kind === "chat") {
      bubble("assistant", result.reply || "收到。");
    } else if (result.taskId && (!currentTask || result.taskId !== currentTask.taskId)) {
      resetApproveArm();
      expanded = true;
      bubble("assistant", "已接收任务 " + result.taskId + "，正在执行…");
      const task = { ...result, repo: currentRepo };
      paint(task);
      const params = new URLSearchParams(location.search);
      params.set("repo", currentRepo);
      params.set("taskId", result.taskId);
      history.replaceState(null, "", "?" + params);
      poll(result.taskId, currentRepo);
    } else {
      bubble("assistant", "已将补充纠偏指令加入当前任务。");
      if (currentTask?.taskId && currentTask?.repo) {
        try {
          paint(await api.task(currentTask.taskId, currentTask.repo));
        } catch {
          /* Polling loop will sync state */
        }
      }
    }
  } catch (error) {
    bubble("assistant", "请求失败：" + error.message);
  } finally {
    sending = false;
    sendBtn.disabled = false;
    syncComposerMode();
  }
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("#composer").requestSubmit();
  }
});

$("#expand-progress").addEventListener("click", () => {
  expanded = !expanded;
  if (currentTask) renderProgress(panel, currentTask, expanded);
});

$("#cancel-task").addEventListener("click", async () => {
  if (!currentTask) return;
  const btn = $("#cancel-task");
  btn.disabled = true;
  try {
    const result = await api.cancel(currentTask.taskId, currentTask.repo);
    pollController?.abort();
    bubble("assistant", "已发送取消请求：" + result.status);
    paint(await api.task(currentTask.taskId, currentTask.repo), { notify: true });
  } catch (error) {
    bubble("assistant", "取消失败：" + error.message);
  } finally {
    btn.disabled = false;
  }
});

$("#show-diff").addEventListener("click", async () => {
  if (!currentTask) return;
  try {
    showDiff($("#diff-dialog"), await api.diff(currentTask.taskId, currentTask.repo));
  } catch (error) {
    bubble("assistant", "Diff 读取失败：" + error.message);
  }
});

$("#close-diff").addEventListener("click", () => $("#diff-dialog").close());

approveCancelBtn.addEventListener("click", () => resetApproveArm());

approveBtn.addEventListener("click", async () => {
  if (!currentTask) return;
  if (!confirmApproveArmed) {
    confirmApproveArmed = true;
    approveBtn.textContent = "确认批准";
    approveBtn.classList.add("armed");
    approveCancelBtn.hidden = false;
    return;
  }
  approveBtn.disabled = true;
  approveCancelBtn.hidden = true;
  try {
    const result = await api.approve(currentTask.taskId, currentTask.repo);
    resetApproveArm();
    const prText = result.prNumber || currentTask.pr?.number ? "PR #" + (result.prNumber || currentTask.pr?.number) : "PR";
    const lines = [
      prText + " 已合并，合并 SHA：" + (result.mergeSha || ""),
      result.needsDeploy
        ? "提示：此次合并涉及 V2 自身代码，需要单独部署新版本才能生效。可点击下方「申请部署」按钮或直接发送部署指令。"
        : "此次仅为文档变更，无需部署。",
    ];
    notifiedStates.add(currentTask.taskId + ":" + result.status + ":approved");
    bubble("assistant", lines.join("\n"));
    paint(await api.task(currentTask.taskId, currentTask.repo));
  } catch (error) {
    resetApproveArm();
    const latest = await api.task(currentTask.taskId, currentTask.repo).catch(() => currentTask);
    paint({ ...latest, error: "PR 合并失败：" + error.message });
    bubble("assistant", "PR 合并失败，任务仍停留在等待审批：" + error.message);
  } finally {
    approveBtn.disabled = false;
  }
});

if (deployBtn) {
  deployBtn.addEventListener("click", async () => {
    if (!currentTask) return;
    deployBtn.disabled = true;
    try {
      const result = await api.deploy(currentTask.taskId, currentTask.repo);
      bubble("assistant", result.message || "已记录部署授权请求。");
      paint(await api.task(currentTask.taskId, currentTask.repo));
    } catch (error) {
      bubble("assistant", "部署申请失败：" + error.message);
    } finally {
      deployBtn.disabled = false;
    }
  });
}

// Always paint visible progress shell before async session check.
renderIdleProgress(panel);

const fixture = new URLSearchParams(location.search).get("fixture");
if (fixture) {
  const awaiting = fixture === "awaiting-approval" || fixture === "diff";
  const task = {
    taskId: "task-fixture-v2-20261223",
    repo: "tianxin1300/openmanus-v2",
    status: awaiting ? "AWAITING_APPROVAL" : "RUNNING",
    prUrl: "https://github.com/tianxin1300/openmanus-v2/pull/1",
    steps: [
      { title: "理解需求并生成动态计划", status: "completed", source: "model" },
      { title: "检查项目结构与现有实现", status: "completed", source: "model" },
      { title: "实施代码修改", status: awaiting ? "completed" : "in_progress", source: "model" },
      { title: "运行自动化验证", status: awaiting ? "completed" : "pending", source: "server" },
      { title: "创建交付 PR", status: awaiting ? "completed" : "pending", source: "server" },
      { title: "等待用户审批", status: awaiting ? "in_progress" : "pending", source: "server", id: "server-approval" },
    ],
  };
  $("#repo").value = task.repo;
  $("#session-state").textContent = "UI 验收夹具";
  bubble("user", "请完成 V2 聊天执行链的第一版交付，并在验证通过后创建 PR。");
  bubble(
    "assistant",
    "任务已进入 " + task.status + "。已完成代码修改、自动化验证并创建交付 PR，当前等待用户审批。\n" +
      task.prUrl +
      "\n此页面为 CI 截图夹具，不会调用后端或执行真实写入。"
  );
  expanded = true;
  paint(task);
  input.disabled = true;
  sendBtn.disabled = true;
  $("#cancel-task").disabled = true;
  approveBtn.disabled = true;
  if (fixture === "diff") {
    showDiff($("#diff-dialog"), {
      diff: [
        {
          status: "modified",
          path: "src/orchestrator/runner.mjs",
          before: "const task = await store.get(taskId);\nreturn task;",
          after: 'const task = await store.get(taskId);\nawait audit.append(taskId, { type: "task.restored" });\nreturn task;',
        },
      ],
    });
  }
} else {
  try {
    const session = await api.session();
    const sEl = $("#session-state");
    sEl.textContent = session.user?.email || "已登录";
    sEl.classList.add("signed-in");
    const params = new URLSearchParams(location.search);
    const id = params.get("taskId");
    const repository = params.get("repo");
    if (repository) {
      $("#repo").value = repository;
    } else if (!$("#repo").value.trim() && Array.isArray(session.allowedRepos) && session.allowedRepos.length) {
      $("#repo").value = session.allowedRepos[0];
    }
    if (id && repo()) {
      const task = await api.task(id, repo());
      expanded = true;
      paint(task);
      if (task.instruction) {
        bubble("user", task.instruction);
      }
      if (!isTerminalStatus(task.status)) poll(id, repo());
      else notifyTransition(task);
    }
  } catch {
    $("#session-state").textContent = "登录";
  }
}
