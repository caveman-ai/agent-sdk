import test from "node:test";
import assert from "node:assert/strict";
import {
  THREAD_INITIAL_STATE,
  hydrateThreadSnapshot,
  prependThreadHistory,
  reduceThreadEvent,
} from "../src/thread-reducer.js";

test("thread reducer hydrates snapshot, streams deltas, reconciles optimistic echoes, and derives workstation banners", () => {
  let state = hydrateThreadSnapshot({
    thread: { id: "thr_1", title: "Demo" },
    capabilities: { streaming_deltas: true, streaming_tool_output: true },
    hasMoreBefore: true,
    oldestSeq: 10,
    newestSeq: 11,
    events: [
      { seq: 10, type: "user.message", created_at: "t1", data: { text: "old prompt", input_id: "in_0" } },
      { seq: 11, type: "agent.message", created_at: "t2", data: { text: "old reply" } },
    ],
  });

  assert.equal(state.messages.length, 2);
  assert.equal(state.hasMoreBefore, true);

  // Prepend older page cleanly
  state = prependThreadHistory(state, {
    hasMoreBefore: false,
    oldestSeq: 1,
    events: [
      { seq: 1, type: "user.message", created_at: "t0", data: { text: "earliest", input_id: "in_early" } },
    ],
  });
  assert.equal(state.messages.length, 3);
  assert.equal(state.messages[0].text, "earliest");
  assert.equal(state.hasMoreBefore, false);

  // Optimistic echo reconciled without duplication when durable user.message lands
  state = {
    ...state,
    messages: [...state.messages, { id: "opt_1", role: "user", text: "new task", optimistic: true }],
  };
  state = reduceThreadEvent(state, {
    seq: 12,
    type: "user.message",
    created_at: "t3",
    data: { text: "new task", input_id: "in_1" },
  });
  assert.equal(state.messages.filter((m) => m.text === "new task").length, 1);
  assert.equal(state.messages[state.messages.length - 1].optimistic, false);

  // Live deltas stream into draft and live tool work group
  state = reduceThreadEvent(state, { seq: -1, type: "agent.message.delta", created_at: "t4", data: { delta: "Hi " } });
  state = reduceThreadEvent(state, { seq: -2, type: "agent.message.delta", created_at: "t5", data: { delta: "there" } });
  assert.equal(state.streamingText, "Hi there");
  assert.equal(state.phase, "working");

  state = reduceThreadEvent(state, { seq: 13, type: "agent.tool_use", created_at: "t6", data: { id: "tc_1", name: "bash", input: { cmd: "ls" } } });
  state = reduceThreadEvent(state, { seq: -3, type: "agent.tool_output.delta", created_at: "t7", data: { tool_use_id: "tc_1", delta: "line1\n" } });
  state = reduceThreadEvent(state, { seq: -4, type: "agent.tool_output.delta", created_at: "t8", data: { tool_use_id: "tc_1", delta: "line2\n" } });
  assert.equal(state.workGroups[0].output, "line1\nline2\n");
  assert.equal(state.workGroups[0].status, "running");

  state = reduceThreadEvent(state, { seq: 14, type: "agent.tool_result", created_at: "t9", data: { tool_use_id: "tc_1", is_error: false, output: "line1\nline2\n" } });
  assert.equal(state.workGroups[0].status, "completed");

  // Plan checklist & proposed plan banners
  state = reduceThreadEvent(state, {
    seq: 15,
    type: "plan.updated",
    created_at: "t10",
    data: { steps: [{ step: "A", status: "completed" }, { step: "B", status: "in_progress" }] },
  });
  assert.equal(state.tasks.done, 1);
  assert.equal(state.tasks.total, 2);

  state = reduceThreadEvent(state, {
    seq: 16,
    type: "plan.proposed",
    created_at: "t11",
    data: { plan_id: "p_1", title: "Arch", plan: "## Plan", status: "pending" },
  });
  assert.equal(state.phase, "awaiting_plan");
  assert.equal(state.proposedPlan.planId, "p_1");

  // Deduplication: replaying seq 16 is a no-op
  const deduped = reduceThreadEvent(state, {
    seq: 16,
    type: "plan.proposed",
    created_at: "t11",
    data: { plan_id: "p_1", title: "Arch", plan: "## Plan", status: "pending" },
  });
  assert.equal(deduped, state);
});

test("THREAD_INITIAL_STATE starts clean", () => {
  assert.equal(THREAD_INITIAL_STATE.phase, "idle");
  assert.equal(THREAD_INITIAL_STATE.messages.length, 0);
});
