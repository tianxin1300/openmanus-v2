import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.mjs";
test("Worker entrypoint routes Access login and denies unauthenticated API requests",async()=>{
  const login=await worker.fetch(new Request("https://app.example/api/login"),{ASSETS:{fetch:async()=>new Response("asset")}});
  assert.equal(login.status,302);
  assert.equal(login.headers.get("location"),"https://app.example/cdn-cgi/access/login");
  const denied=await worker.fetch(new Request("https://app.example/api/session"),{ASSETS:{fetch:async()=>new Response("asset")}});
  assert.equal(denied.status,401);
});
test("Worker serves frontend assets through the configured assets binding",async()=>{
  const response=await worker.fetch(new Request("https://app.example/"),{ASSETS:{fetch:async()=>new Response("frontend-ok")}});
  assert.equal(await response.text(),"frontend-ok");
});
