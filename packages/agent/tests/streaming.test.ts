import test from "node:test";
import assert from "node:assert/strict";
import {
  LiveEventCoalescer,
  defineAgent,
  runInProcess,
  streamInProcess,
  type EphemeralDeltaEvent,
  type LiveSessionEvent,
} from "../src/index.ts";

const fakeModel = {
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 200_000,
  maxTokens: 8192,
} as any;

function makeStreamingModelFn(chunks: { thinking?: string[]; text: string[] }) {
  return (_model: any, _context: any, _opts: any) => {
    const fullThinking = (chunks.thinking ?? []).join("");
    const fullText = chunks.text.join("");
    const content = [
      ...(fullThinking ? [{ type: "thinking", thinking: fullThinking }] : []),
      { type: "text", text: fullText },
    ];
    const finalMsg = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content,
      usage: {
        input: 100,
        output: 40,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 140,
        cost: { input: 0.0003, output: 0.0006, cacheRead: 0, cacheWrite: 0, total: 0.0009 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };

    const events: any[] = [{ type: "start", partial: finalMsg }];
    let contentIndex = 0;
    if (chunks.thinking && chunks.thinking.length > 0) {
      for (const delta of chunks.thinking) {
        events.push({ type: "thinking_delta", contentIndex, delta, partial: finalMsg });
      }
      contentIndex += 1;
    }
    for (const delta of chunks.text) {
      events.push({ type: "text_delta", contentIndex, delta, partial: finalMsg });
    }
    events.push({ type: "done", reason: "stop", message: finalMsg });

    return {
      async *[Symbol.asyncIterator]() {
        for (const ev of events) yield ev;
      },
      result: async () => finalMsg,
    };
  };
}

test("runInProcess emits token-level message, thinking, and incremental UI block deltas", async () => {
  const agent = defineAgent({
    name: "analyst",
    instructions: "Report metrics clearly.",
    computer: "none",
  });

  const deltas: EphemeralDeltaEvent[] = [];
  const res = await runInProcess({
    agent,
    task: "Summarize latency",
    model: fakeModel,
    stream: makeStreamingModelFn({
      thinking: ["Checking ", "latency numbers."],
      text: [
        "Summary:\n\n```caveman-ui\n",
        '{"id":"lat-1","component":"metrics","items":[{"label":"p50","value":"12ms"}',
        ',{"label":"p99","value":"48ms"}]}\n```\n',
      ],
    }),
    onDelta: (ev) => deltas.push(ev),
  });

  const thinkingDeltas = deltas.filter((d) => d.type === "agent.thinking.delta");
  const textDeltas = deltas.filter((d) => d.type === "agent.message.delta");
  const uiDeltas = deltas.filter((d) => d.type === "agent.ui.block.delta");

  assert.equal(thinkingDeltas.map((d) => d.data.delta).join(""), "Checking latency numbers.");
  assert.equal(textDeltas.length, 3);
  assert.ok(uiDeltas.length >= 2, "expected progressive UI block deltas as items streamed in");
  assert.equal((uiDeltas[0]!.data.props.items as unknown[]).length, 1);
  assert.equal((uiDeltas.at(-1)!.data.props.items as unknown[]).length, 2);

  const durableUi = res.events.filter((e) => e.type === "agent.ui.block");
  assert.equal(durableUi.length, 1);
  // Positional ID stays immutable across streaming deltas and durable emission.
  assert.equal(durableUi[0]!.data.id, "m1:c1:3");
  assert.equal(durableUi[0]!.data.streaming, false);

  const durableThinking = res.events.filter((e) => e.type === "agent.thinking");
  assert.equal(durableThinking.length, 1);
  assert.equal(durableThinking[0]!.data.text, "Checking latency numbers.");
});

test("streamInProcess yields live deltas and durable events in causal order", async () => {
  const agent = defineAgent({
    name: "streamer",
    instructions: "Stream briefly.",
    computer: "none",
  });

  const stream = streamInProcess({
    agent,
    task: "Say hello",
    model: fakeModel,
    stream: makeStreamingModelFn({
      text: ["Hello ", "world", "!"],
    }),
  });

  const seen: LiveSessionEvent[] = [];
  for await (const ev of stream) {
    seen.push(ev);
  }
  const result = await stream.result;

  const deltaIndices = seen.map((e, i) => (e.type === "agent.message.delta" ? i : -1)).filter((i) => i >= 0);
  const messageIndex = seen.findIndex((e) => e.type === "agent.message");
  assert.equal(deltaIndices.length, 3);
  assert.ok(messageIndex > deltaIndices.at(-1)!, "durable agent.message must arrive after its deltas");
  assert.equal(result.text, "Hello world!");
});

test("LiveEventCoalescer uses latest-wins for ui.block.delta and merges tool_use.delta", () => {
  const emitted: LiveSessionEvent[] = [];
  const coalescer = new LiveEventCoalescer({
    windowMs: 50,
    onEmit: (ev) => emitted.push(ev),
  });

  coalescer.push({
    seq: -1,
    type: "agent.tool_use.delta",
    created_at: "2026-12-19T00:00:00Z",
    data: { id: "tc_1", name: "search", delta: '{"q":"he' },
  });
  coalescer.push({
    seq: -2,
    type: "agent.tool_use.delta",
    created_at: "2026-12-19T00:00:00Z",
    data: { id: "tc_1", delta: 'llo"}' },
  });
  coalescer.push({
    seq: -3,
    type: "agent.ui.block.delta",
    created_at: "2026-12-19T00:00:00Z",
    data: { id: "u1", component: "metrics", props: { items: [{ label: "A", value: "1" }] }, streaming: true, fallback_markdown: "| A | 1 |" },
  });
  coalescer.push({
    seq: -4,
    type: "agent.ui.block.delta",
    created_at: "2026-12-19T00:00:00Z",
    data: { id: "u1", component: "metrics", props: { items: [{ label: "A", value: "1" }, { label: "B", value: "2" }] }, streaming: true, fallback_markdown: "| A | 1 |\n| B | 2 |" },
  });
  coalescer.dispose();

  assert.equal(emitted.length, 2);
  assert.equal(emitted[0]!.type, "agent.tool_use.delta");
  assert.equal((emitted[0] as any).data.delta, '{"q":"hello"}');
  assert.equal(emitted[1]!.type, "agent.ui.block.delta");
  assert.equal(((emitted[1] as any).data.props.items as unknown[]).length, 2);
});
