export function createFixtureTask(fixture) {
  const awaiting = fixture === "awaiting-approval" || fixture === "diff";
  const now = Date.now();
  return {
    task: {
      taskId: "task-fixture-v2-20261223",
      repo: "tianxin1300/openmanus-v2",
      instruction: "请完成 V2 聊天执行链的第一版交付，并在验证通过后创建 PR。",
      status: awaiting ? "AWAITING_APPROVAL" : "EXECUTING",
      prUrl: "https://github.com/tianxin1300/openmanus-v2/pull/1",
      modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
      createdAt: new Date(now - 18000).toISOString(),
      updatedAt: new Date(now).toISOString(),
      steps: [
        { title: "理解需求并生成动态计划", status: "completed", source: "model" },
        { title: "检查项目结构与现有实现", status: "completed", source: "model" },
        { title: "实施代码修改", status: awaiting ? "completed" : "in_progress", source: "model" },
        { title: "运行自动化验证", status: awaiting ? "completed" : "pending", source: "server" },
        { title: "创建交付 PR", status: awaiting ? "completed" : "pending", source: "server" },
        { title: "等待用户审批", status: awaiting ? "in_progress" : "pending", source: "server", id: "server-approval" },
      ],
    },
    diffData: fixture === "diff" ? {
      diff: [{
        status: "modified",
        path: "src/orchestrator/runner.mjs",
        before: "const task = await store.get(taskId);\nreturn task;",
        after: 'const task = await store.get(taskId);\nawait audit.append(taskId, { type: "task.restored" });\nreturn task;',
      }],
    } : null,
  };
}

export function renderFixtureView({ fixture, setRepo, addMessage, paint, showDiff, setExpanded, input, sendBtn, approveBtn }) {
  const { task, diffData } = createFixtureTask(fixture);
  setRepo(task.repo);
  document.querySelector("#session-state").textContent = "UI";
  addMessage("user", task.instruction);
  addMessage(
    "assistant",
    "任务已进入 `" + task.status + "`。已完成代码修改、自动化验证并创建交付 PR，当前等待用户审批。\n\n" +
      "```bash\ngh pr view " + task.prUrl + "\n```\n\n此页面为 CI 截图夹具，不会调用后端或执行真实写入。",
    { modelUsed: task.modelUsed }
  );
  setExpanded(true);
  paint(task);
  input.disabled = true;
  sendBtn.disabled = true;
  document.querySelector("#cancel-task").disabled = true;
  approveBtn.disabled = true;
  if (diffData) showDiff(document.querySelector("#diff-dialog"), diffData);
}
