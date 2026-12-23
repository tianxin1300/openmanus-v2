export function renderProgress(panel,task,expanded) {
  const steps=task.steps||[],current=steps.find((s)=>s.status==="in_progress")||steps.find((s)=>s.status==="failed");
  const done=steps.filter((s)=>s.status==="completed").length;
  panel.querySelector("#progress-step").textContent=current?.title||task.status;
  panel.querySelector("#progress-count").textContent=done+" / "+steps.length;
  panel.querySelector("#progress-fill").style.width=(steps.length?done/steps.length*100:0)+"%";
  const list=panel.querySelector("#progress-list"); list.replaceChildren();
  for(const step of steps) {
    const li=document.createElement("li"); li.className=step.status;
    const icon=document.createElement("span"); icon.className="step-icon";
    icon.textContent=step.status==="completed"?"✓":step.status==="failed"?"!":step.status==="in_progress"?"":"·";
    const label=document.createElement("span"); label.textContent=step.title; li.append(icon,label);
    if(step.error) { const error=document.createElement("pre"); error.textContent=step.error; li.append(error); }
    list.append(li);
  }
  list.hidden=!expanded;
  panel.querySelector("#expand-progress").setAttribute("aria-expanded",String(expanded));
  panel.querySelector("#expand-progress").textContent=expanded?"收起":"展开";
  panel.querySelector("#task-actions").hidden=!["AWAITING_APPROVAL","FAILED"].includes(task.status);
  panel.querySelector("#approve-task").hidden=task.status!=="AWAITING_APPROVAL"||Boolean(task.approvedAt);
  panel.querySelector("#cancel-task").hidden=["AWAITING_APPROVAL","DELIVERED","FAILED","CANCELLED","TIMED_OUT"].includes(task.status);
  panel.dataset.taskId=task.taskId; panel.dataset.repo=task.repo;
}
