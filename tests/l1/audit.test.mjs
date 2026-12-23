import test from "node:test";
import assert from "node:assert/strict";
import {createAuditWriter} from "../../src/audit/event-writer.mjs";
test("audit append failure rejects the event instead of allowing side effects",async()=>{
  const writer=createAuditWriter({append:async()=>({ok:false})});
  const event={eventId:"e1",type:"task.created",occurredAt:"2026-12-23T00:00:00Z",tenantId:"t",taskId:"id",correlationId:"c",schemaVersion:"v1",payload:{}};
  await assert.rejects(()=>writer.write(event),/audit_append_failed/);
});
test("audit payload rejects credential fields",async()=>{
  const writer=createAuditWriter({append:async()=>({ok:true})});
  const event={eventId:"e2",type:"task.created",occurredAt:"2026-12-23T00:00:00Z",tenantId:"t",taskId:"id",correlationId:"c",schemaVersion:"v1",payload:{api_key:"do-not-store"}};
  await assert.rejects(()=>writer.write(event),/secret_field_forbidden/);
});
