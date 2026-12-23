import { showDiff } from "./diff.mjs";

export function notifyTaskTransition({ task, notifiedStates, addMessage, api, onDiffReady }) {
  if (!task?.taskId) return;
  const key = task.taskId + ":" + task.status;
  if (notifiedStates.has(key)) return;
  notifiedStates.add(key);
  if (task.status === "AWAITING_APPROVAL") {
    const pr = task.pr?.url || task.prUrl || "";
    const diff = Array.isArray(task.diff) ? task.diff : [];
    const text = pr ? "已完成修改与验证，PR 待审批：\n" + pr : "已完成修改与验证，等待审批。";
    if (diff.length) {
      addMessage("assistant", text, { modelUsed: task.modelUsed, retryText: task.instruction, at: task.updatedAt, diff });
    } else if (api?.diff) {
      api.diff(task.taskId, task.repo).then((res) => {
        const d = Array.isArray(res?.diff) ? res.diff : [];
        if (d.length) onDiffReady?.(res);
        addMessage("assistant", text, { modelUsed: task.modelUsed, retryText: task.instruction, at: task.updatedAt, ...(d.length ? { diff: d } : {}) });
      }).catch(() => {
        addMessage("assistant", text, { modelUsed: task.modelUsed, retryText: task.instruction, at: task.updatedAt });
      });
    } else {
      addMessage("assistant", text, { modelUsed: task.modelUsed, retryText: task.instruction, at: task.updatedAt });
    }
  } else if (task.status === "DELIVERED" && task.mergeSha) {
    const prText = task.pr?.number ? "PR #" + task.pr.number : "PR";
    const diff = Array.isArray(task.diff) ? task.diff : [];
    addMessage("assistant", prText + " 已合并（`" + task.mergeSha.slice(0, 8) + "`）。", {
      modelUsed: task.modelUsed,
      retryText: task.instruction,
      at: task.updatedAt,
      ...(diff.length ? { diff } : {}),
    });
  } else if (task.status === "FAILED") {
    addMessage("assistant", "任务失败：" + (task.error || "未知错误"), {
      modelUsed: task.modelUsed,
      retryText: task.instruction,
      at: task.updatedAt,
    });
  } else if (task.status === "CANCELLED") {
    addMessage("assistant", "任务已取消。", { retryText: task.instruction, at: task.updatedAt });
  }
}

export async function runTaskCancel({ api, task, pollController, addMessage, paint }) {
  if (!task) return;
  const btn = document.querySelector("#cancel-task");
  btn.disabled = true;
  try {
    const result = await api.cancel(task.taskId, task.repo);
    pollController?.abort();
    addMessage("assistant", "已发送取消请求：" + result.status);
    paint(await api.task(task.taskId, task.repo), { notify: true });
  } catch (error) {
    addMessage("assistant", "取消失败：" + error.message);
  } finally {
    btn.disabled = false;
  }
}

export async function runShowDiff({ api, task, addMessage, fileViewer }) {
  if (!task) return addMessage("assistant", "当前没有可查看 Diff 的任务。");
  try {
    const data = await api.diff(task.taskId, task.repo);
    if (fileViewer) fileViewer.openReview(data);
    else showDiff(document.querySelector("#diff-dialog"), data);
  } catch (error) {
    addMessage("assistant", "Diff 读取失败：" + error.message);
  }
}

export async function runTaskApprove({ api, task, approveBtn, approveCancelBtn, resetApproveArm, notifiedStates, addMessage, paint }) {
  if (!task) return;
  approveBtn.disabled = true;
  approveCancelBtn.hidden = true;
  try {
    const result = await api.approve(task.taskId, task.repo);
    resetApproveArm();
    const prText = result.prNumber || task.pr?.number ? "PR #" + (result.prNumber || task.pr?.number) : "PR";
    const lines = [
      prText + " 已合并，合并 SHA：`" + (result.mergeSha || "") + "`",
      result.needsDeploy
        ? "此次合并涉及 V2 代码，如需上线请点击「申请部署」。"
        : "此次仅为文档变更，无需部署。",
    ];
    notifiedStates.add(task.taskId + ":" + result.status);
    addMessage("assistant", lines.join("\n"), { modelUsed: task.modelUsed });
    paint(await api.task(task.taskId, task.repo));
  } catch (error) {
    resetApproveArm();
    const latest = await api.task(task.taskId, task.repo).catch(() => task);
    paint({ ...latest, error: "PR 合并失败：" + error.message });
    addMessage("assistant", "PR 合并失败，任务仍停留在等待审批：" + error.message);
  } finally {
    approveBtn.disabled = false;
  }
}
