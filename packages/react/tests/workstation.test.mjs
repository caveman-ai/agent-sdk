import test from "node:test";
import assert from "node:assert/strict";
import {
  THREAD_INITIAL_STATE,
  closeAsk,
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

test("an ask someone else answered closes, and only that ask", () => {
  const ask = (seq, ask_id) => ({ seq, type: "requires_action", data: { kind: "approval", ask_id, tool: "issue_refund", input: {} } });
  const resolved = (seq, ask_id) => ({ seq, type: "action.resolved", data: { ask_id, by: "caller" } });
  const waiting = [{ seq: 1, type: "session.status", data: { status: "running" } }, ask(2, "ask_1")].reduce(reduceThreadEvent, THREAD_INITIAL_STATE);
  assert.equal(waiting.phase, "awaiting_approval");

  const other = reduceThreadEvent(waiting, resolved(3, "ask_0"));
  assert.equal(other.pendingApproval.ask_id, "ask_1");
  assert.equal(other.phase, "awaiting_approval");

  const closed = reduceThreadEvent(other, resolved(4, "ask_1"));
  assert.equal(closed.pendingApproval, null);
  assert.equal(closed.phase, "working");

  const stopping = reduceThreadEvent({ ...waiting, phase: "stopping" }, resolved(3, "ask_1"));
  assert.equal(stopping.phase, "stopping", "closing an ask does not undo a stop");
});

test("a replaced history is the whole conversation from then on", () => {
  const before = [
    { seq: 1, type: "user.message", data: { text: "old question" } },
    { seq: 2, type: "assistant.message", data: { text: "old answer" } },
  ].reduce(reduceThreadEvent, THREAD_INITIAL_STATE);
  const after = reduceThreadEvent(before, {
    seq: 3,
    type: "thread.history_replaced",
    data: { messages: [{ role: "user", text: "edited question" }, { role: "assistant", text: "kept answer" }] },
  });
  assert.deepEqual(after.messages.map((m) => [m.role, m.text]), [["user", "edited question"], ["assistant", "kept answer"]]);
  assert.equal(new Set(after.messages.map((m) => m.id)).size, 2);
});

test("asks open together are each shown until they are answered", () => {
  for (const [kind, field] of [["approval", "pendingApproval"], ["question", "pendingQuestions"]]) {
    const open = ["ask_1", "ask_2"].map((ask_id, i) => ({ seq: i + 1, type: "requires_action", data: { kind, ask_id, question: "?" } })).reduce(reduceThreadEvent, THREAD_INITIAL_STATE);
    assert.equal(open[field].ask_id, "ask_2");
    const one = closeAsk(open, "ask_2");
    assert.equal(one[field].ask_id, "ask_1", "the other still waits");
    assert.equal(reduceThreadEvent(one, { seq: 3, type: "action.resolved", data: { ask_id: "ask_2", by: "caller" } })[field].ask_id, "ask_1");
    assert.equal(closeAsk(one, "ask_1")[field], null);
    assert.equal(reduceThreadEvent(open, { seq: 3, type: "turn.terminal", data: {} })[field], null);
  }
});

test("nothing from before a replaced history comes back by scrolling up", () => {
  const said = (seq, text) => ({ seq, type: "user.message", data: { text } });
  const replaced = { seq: 3, type: "thread.history_replaced", data: { messages: [{ role: "user", text: "edited" }] } };
  const texts = (state) => state.messages.map((m) => m.text);

  const hydrated = hydrateThreadSnapshot({ events: [replaced, said(4, "next")], hasMoreBefore: true, oldestSeq: 3, newestSeq: 4 });
  assert.equal(hydrated.hasMoreBefore, false);
  assert.deepEqual(texts(prependThreadHistory(hydrated, { events: [said(1, "old")], hasMoreBefore: false, oldestSeq: 1 })), ["edited", "next"]);

  const later = hydrateThreadSnapshot({ events: [said(4, "next")], hasMoreBefore: true, oldestSeq: 4, newestSeq: 4 });
  const paged = prependThreadHistory(later, { events: [said(2, "old"), replaced], hasMoreBefore: true, oldestSeq: 2 });
  assert.deepEqual(texts(paged), ["edited", "next"]);
  assert.equal(paged.hasMoreBefore, false);
});
