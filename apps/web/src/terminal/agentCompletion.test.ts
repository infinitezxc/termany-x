import assert from "node:assert/strict";
import test from "node:test";
import { completionRead } from "./agentCompletion";

test("initial and repeated snapshots of old completions stay quiet", () => {
  const read = completionRead(undefined, 1, false);
  assert.equal(read, true);
  assert.equal(completionRead({ status: "done", taskEpoch: 1, read }, 1), true);
});

test("only observing working to done for the same turn starts a notification", () => {
  const working = { status: "working", taskEpoch: 2 } as const;
  assert.equal(completionRead(working, 2), false);
  assert.equal(completionRead(working, 3), true);
  assert.equal(completionRead({ status: "error", taskEpoch: 2 }, 2), true);
  assert.equal(completionRead(working, 2, true), true);
});

test("unread persists across reconnects until acknowledged, then stays read", () => {
  const done = { status: "done", taskEpoch: 2, read: false } as const;
  assert.equal(completionRead(done, 2), false);
  assert.equal(completionRead(done, 2, true), true);
  assert.equal(completionRead({ ...done, read: true }, 2), true);
  assert.equal(completionRead(done, 3), true);
});
