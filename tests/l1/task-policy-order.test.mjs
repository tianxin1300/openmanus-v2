import test from "node:test";
import assert from "node:assert/strict";
import {readTask} from "../../src/orchestrator/tasks.mjs";

test("task lookup is not performed until the server-derived policy principal is valid", async () => {
  let reads = 0;
  const env = {
    TASKS: {
      idFromName() {
        return {
          fetch: async () => {
            reads += 1;
            return Response.json(null);
          },
        };
      },
    },
  };
  const response = await readTask(
    "task-a",
    new URL("https://worker.example/api/tasks/task-a?repo=org/repo"),
    env,
    { userId: "user-a", actorId: null },
  );
  assert.equal(response.status, 403);
  assert.equal(reads, 0);
});
