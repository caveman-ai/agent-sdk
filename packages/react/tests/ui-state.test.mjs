import test from "node:test";
import assert from "node:assert/strict";
import {
  THREAD_INITIAL_STATE,
  createPreservedStateStore,
  prependThreadHistory,
  reduceThreadEvent,
} from "../src/index.js";

test("createPreservedStateStore retains per-block interaction state and evicts inactive LRU scopes", () => {
  const store = createPreservedStateStore({ maxScopes: 2 });
  let hits = 0;
  const off = store.subscribe("msg-1", "chk-1", () => {
    hits += 1;
  });

  assert.deepEqual(store.get("msg-1", "chk-1", { checked: false }), { checked: false });
  store.set("msg-1", "chk-1", (prev) => ({ checked: !prev.checked }), { checked: false });
  assert.deepEqual(store.get("msg-1", "chk-1", { checked: false }), { checked: true });
  assert.equal(hits, 1);

  // Adding two more scopes evicts the unsubscribed scope (`msg-2`) while preserving active `msg-1`.
  store.set("msg-2", "tab-1", "details", "summary");
  store.set("msg-3", "tab-1", "raw", "summary");
  assert.equal(store.size(), 2);
  assert.deepEqual(store.get("msg-1", "chk-1", { checked: false }), { checked: true });
  assert.equal(store.get("msg-2", "tab-1", "summary"), "summary");
  assert.equal(store.get("msg-3", "tab-1", "summary"), "raw");

  // Once unsubscribed, `msg-1` becomes eligible for LRU eviction.
  off();
  store.get("msg-3", "tab-1", "summary");
  store.set("msg-4", "tab-1", "next", "summary");
  assert.equal(store.size(), 2);
  assert.deepEqual(store.get("msg-1", "chk-1", { checked: false }), { checked: false });

  store.clearScope("msg-4");
  assert.equal(store.get("msg-4", "tab-1", "summary"), "summary");
});

test("prependThreadHistory preserves older UI blocks and turn.terminal settles open streaming blocks", () => {
  let state = { ...THREAD_INITIAL_STATE, seenSeqs: new Set() };
  state = reduceThreadEvent(state, {
    seq: -1,
    type: "agent.ui.block.delta",
    data: { id: "blk", turn_id: "t2", component: "metrics", props: { items: [] }, streaming: true, fallback_markdown: "" },
  });
  state = reduceThreadEvent(state, { seq: 10, type: "turn.terminal", data: { turn_id: "t2" } });
  assert.equal(state.uiBlocks.length, 1);
  assert.equal(state.uiBlocks[0].streaming, false);

  const merged = prependThreadHistory(state, {
    events: [
      {
        seq: 2,
        type: "agent.ui.block",
        data: { id: "blk", turn_id: "t1", component: "kv", props: { items: [] }, fallback_markdown: "" },
      },
    ],
    hasMoreBefore: false,
    oldestSeq: 2,
  });
  assert.equal(merged.uiBlocks.length, 2);
  assert.equal(merged.uiBlocks[0].turnId, "t1");
  assert.equal(merged.uiBlocks[1].turnId, "t2");
});

test("reduceThreadEvent updates streaming UI blocks and tool args in place", () => {
  let state = { ...THREAD_INITIAL_STATE, seenSeqs: new Set() };

  state = reduceThreadEvent(state, {
    seq: -1,
    type: "agent.tool_use.delta",
    data: { id: "tc1", name: "read", delta: '{"path":"a' },
  });
  state = reduceThreadEvent(state, {
    seq: -2,
    type: "agent.tool_use.delta",
    data: { id: "tc1", delta: '.ts"}' },
  });
  assert.equal(state.streamingToolArgs.tc1.name, "read");
  assert.equal(state.streamingToolArgs.tc1.rawArgs, '{"path":"a.ts"}');

  state = reduceThreadEvent(state, {
    seq: 1,
    type: "agent.tool_use",
    data: { id: "tc1", name: "read", input: { path: "a.ts" } },
  });
  assert.equal(state.streamingToolArgs.tc1, undefined);

  state = reduceThreadEvent(state, {
    seq: -3,
    type: "agent.ui.block.delta",
    data: {
      id: "ui-1",
      component: "metrics",
      props: { items: [{ label: "Speed", value: "2x" }] },
      streaming: true,
      fallback_markdown: "| Speed | 2x |",
    },
  });
  assert.equal(state.uiBlocks.length, 1);
  assert.equal(state.uiBlocks[0].streaming, true);

  state = reduceThreadEvent(state, {
    seq: 2,
    type: "agent.ui.block",
    data: {
      id: "ui-1",
      component: "metrics",
      props: { items: [{ label: "Speed", value: "2x" }, { label: "Cost", value: "-40%" }] },
      streaming: false,
      fallback_markdown: "| Speed | 2x |\n| Cost | -40% |",
    },
  });
  assert.equal(state.uiBlocks.length, 1);
  assert.equal(state.uiBlocks[0].streaming, false);
  assert.equal(state.uiBlocks[0].props.items.length, 2);
});
