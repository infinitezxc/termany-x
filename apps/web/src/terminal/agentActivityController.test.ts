import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { AgentActivityController, type AgentActivity } from "./agentActivityController";
import { AGENT_IDLE_QUIET_MS as quiet } from "./agentActivityPrompt";

const idle = "Review complete.\n› Ask Codex to do anything\n? for shortcuts";
const busy = "• Working (esc to interrupt)\n› Ask Codex to do anything";

function pendingReply() {
  let resolve!: (reply: { accepted: boolean }) => void;
  const promise = new Promise<{ accepted: boolean }>((done) => { resolve = done; });
  return { promise, resolve };
}

function pane(t: TestContext) {
  const state = {
    activity: { status: "working", taskEpoch: 1, updatedAt: 0 } as AgentActivity,
    visible: idle,
    applied: 0,
    requests: [] as { status: string; taskEpoch: number; signal: AbortSignal; sawBusy?: boolean; agentActive: boolean }[],
    reply: async (): Promise<{ accepted?: boolean }> => ({ accepted: true }),
  };
  const controller = new AgentActivityController({
    current: () => state.activity,
    screen: () => ({ visible: state.visible, cursorLine: "", isAlternate: true }),
    optimisticWorking(previous) { state.activity = { ...previous, status: "working" }; },
    rollback(previous) { state.activity = previous; },
    report(report, signal) {
      state.requests.push({ ...report, signal });
      return state.reply();
    },
    apply() { state.applied++; },
  });
  t.after(() => controller.dispose());
  return { state, controller };
}

test("a quiet snapshot restarts the idle window and reports without another write", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { state, controller } = pane(t);
  controller.observe();
  t.mock.timers.tick(quiet - 1);
  controller.beginRestore();
  controller.observe();
  t.mock.timers.tick(quiet);
  assert.equal(state.requests.length, 0);
  controller.endRestore(false);
  t.mock.timers.tick(quiet - 1);
  assert.equal(state.requests.length, 0);
  t.mock.timers.tick(1);
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].status, "done");
  assert.equal(state.requests[0].sawBusy, false);
});

test("queued output takes precedence over a restored prompt and records real work", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { state, controller } = pane(t);
  controller.beginRestore();
  controller.endRestore(true);
  t.mock.timers.tick(quiet);
  assert.equal(state.requests.length, 0);
  state.visible = busy;
  controller.observe();
  t.mock.timers.tick(quiet);
  assert.equal(state.requests.length, 0);
  state.visible = idle;
  controller.observe();
  t.mock.timers.tick(quiet);
  assert.equal(state.requests[0].sawBusy, true);
});

test("a submit ignores the old composer and a new epoch gets its own quiet window", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { state, controller } = pane(t);
  controller.submitted(1);
  controller.observe();
  t.mock.timers.tick(quiet);
  assert.equal(state.requests.length, 0);
  state.visible = "new answer\n" + idle;
  controller.observe();
  t.mock.timers.tick(quiet - 1);
  state.activity.taskEpoch++;
  controller.observe();
  t.mock.timers.tick(1);
  assert.equal(state.requests.length, 0);
  t.mock.timers.tick(quiet - 1);
  assert.deepEqual(state.requests.map((r) => r.taskEpoch), [2]);
});

test("closing one pane cancels only its own work and ignores late responses", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const a = pane(t), b = pane(t);
  const pending = pendingReply();
  a.state.reply = () => pending.promise;
  a.controller.observe();
  b.controller.observe();
  t.mock.timers.tick(quiet);
  a.controller.observe();
  a.controller.dispose();
  pending.resolve({ accepted: true });
  await pending.promise;
  assert.equal(a.state.requests.length, 1);
  assert.equal(a.state.requests[0].signal.aborted, true);
  assert.equal(a.state.applied, 0);
  assert.equal(b.state.requests[0].signal.aborted, false);
  assert.equal(b.state.applied, 1);
});

test("a late refusal cannot roll a new task back to the previous completion", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { state, controller } = pane(t);
  controller.observe();
  t.mock.timers.tick(quiet);
  await Promise.resolve();
  state.activity = { ...state.activity, status: "done" };
  const pending = pendingReply();
  state.reply = () => pending.promise;
  state.visible = busy;
  controller.observe();
  assert.equal(state.activity.status, "working");
  state.activity = { ...state.activity, taskEpoch: 2 };
  controller.submitted(2);
  pending.resolve({ accepted: false });
  await pending.promise;
  assert.equal(state.requests[1].signal.aborted, true);
  assert.equal(state.activity.status, "working");
  assert.equal(state.activity.taskEpoch, 2);
  assert.equal(state.applied, 1);
});

test("only a locally settled completion can resume; retry a lost report but respect refusal", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { state, controller } = pane(t);
  state.activity.status = "done";
  state.visible = busy;
  controller.observe();
  assert.equal(state.requests.length, 0);
  state.activity.status = "working";
  state.visible = idle;
  controller.observe();
  t.mock.timers.tick(quiet);
  await Promise.resolve();
  state.activity = { ...state.activity, status: "done", read: true };
  state.visible = busy;
  state.reply = async () => { throw new Error("offline"); };
  controller.observe();
  await Promise.resolve();
  assert.equal(state.activity.status, "done");
  assert.equal(state.activity.read, true);
  state.reply = async () => ({ accepted: false });
  controller.observe();
  await Promise.resolve();
  controller.observe();
  assert.deepEqual(state.requests.map((r) => r.status), ["done", "working", "working"]);
  assert.equal(state.activity.status, "done");
});
