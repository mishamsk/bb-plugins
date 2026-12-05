import { test } from "node:test";
import assert from "node:assert/strict";
import { runProcess } from "../exec.ts";

test("a result that settles before its output ends is incomplete", async () => {
  const complete = await runProcess("/bin/sh", ["-c", "echo done"], { timeoutMs: 5000 });
  assert.deepEqual([complete.code, complete.stdout, complete.truncated], [0, "done\n", false]);
  // The shell exits at once, but a descendant keeps stdout open past the drain deadline.
  const held = await runProcess("/bin/sh", ["-c", "echo partial; sleep 3 & exit 0"], { timeoutMs: 5000 });
  assert.deepEqual([held.code, held.truncated], [0, true]);
});
