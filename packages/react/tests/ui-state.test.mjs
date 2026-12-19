import test from "node:test";
import assert from "node:assert/strict";
import {
  THREAD_INITIAL_STATE,
  createPreservedStateStore,
  reduceThreadEvent,
} from "../src/index.js";

test("createPreservedStateStore retains per-block interaction state and evicts LRU scopes", () => {
  const store = createPreservedStateStore({ maxScopes: 2 });
  let hits = 0;
  const off = store.subscribe("msg-1", "chk-1", () => {
    hits += 1;
  });

  assert.deepEqual(store.get("msg-1", "chk-1", { checked: false }), { checked: false });
  store.set("msg-1", "chk-1", (prev) => ({ checked: !prev.checked }), { checked: false });
  assert.deepEqual(store.get("msg-1", "chk-1", { checked: false }), { checked: true });
  assert.equal(hits, 1);

  // Adding two more scopes evicts the oldest unused scope while preserving active scopes.
  store.set("msg-2", "tab-1", "details", "summary");
  store.set("msg-3", "tab-1", "raw", "summary");
  assert.equal(store.size(), 2);
  assert.deepEqual(store.get("msg-1", "chk-1", { checked: false }), { checked: false });
  assert.equal(store.get("msg-2", "tab-1", "summary"), "details");

  off();
  store.clearScope("msg-2");
  assert.equal(store.get("msg-2", "tab-1", "summary"), "summary");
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
