import test from "node:test";
import assert from "node:assert/strict";
import {TaskRecord} from "../../src/workflow/task-record.mjs";
import {taskObjectKey} from "../../src/workflow/task-store.mjs";
function state(){
  const values=new Map();
  return {storage:{get:async(k)=>values.get(k),put:async(k,v)=>values.set(k,structuredClone(v)),setAlarm:async()=>{}}};
}
function create(taskId,userId,status="RECEIVED",extra={}){
  return new Request("https://task.internal/create",{method:"POST",body:JSON.stringify({taskId,userId,repo:"org/repo",status,version:1,...extra})});
}
test("task storage key includes user, repo and task id",()=>{
  assert.notEqual(taskObjectKey("u","org/repo","task-a"),taskObjectKey("u","org/repo","task-b"));
  assert.notEqual(taskObjectKey("u1","org/repo","task-a"),taskObjectKey("u2","org/repo","task-a"));
  assert.notEqual(taskObjectKey("u","org/one","task-a"),taskObjectKey("u","org/two","task-a"));
});
test("two concurrent task records cannot overwrite one another",async()=>{
  const a=new TaskRecord(state(),{}),b=new TaskRecord(state(),{});
  await Promise.all([a.fetch(create("task-a","user-a")),b.fetch(create("task-b","user-b"))]);
  assert.equal((await a.state.storage.get("task")).taskId,"task-a");
  assert.equal((await b.state.storage.get("task")).taskId,"task-b");
});
test("old task can advance to PR awaiting approval after a newer task is created",async()=>{
  const oldTask=new TaskRecord(state(),{}),newTask=new TaskRecord(state(),{});
  await oldTask.fetch(create("old","u","VERIFYING",{branch:"code/old",headSha:"abc"}));
  await newTask.fetch(create("new","u"));
  const old=await oldTask.state.storage.get("task");
  const response=await oldTask.fetch(new Request("https://task.internal/update",{method:"POST",body:JSON.stringify({taskId:"old",expectedVersion:1,status:"AWAITING_APPROVAL",patch:{pr:{number:42,url:"https://github.com/org/repo/pull/42"}}})}));
  assert.equal(response.status,200);
  const saved=await oldTask.state.storage.get("task");
  assert.equal(saved.branch,"code/old");
  assert.equal(saved.pr.number,42);
  assert.equal((await newTask.state.storage.get("task")).taskId,"new");
});
