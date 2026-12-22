// Another framework's agent as a thread: here one that speaks AG-UI through this package's own server, so every feature
// crosses the wire twice, and agents that say it the way 0.x integrations and chunk-only producers do.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createAgUiBackend, createThreadRuntime, type ThreadRun, type ThreadRunInput } from "../src/index.ts";
import { applyJsonPatch } from "../src/json-patch.ts";
import { agUi } from "../src/protocols/index.ts";
import { questionReply } from "../src/protocols/replies.ts";
import type { QuestionAsk } from "../src/types.ts";
import { billing, refundTool, scriptedBackend, serve, type ScriptedMessage } from "./support/scripted-agent.ts";

const collect = async (run: ThreadRun) => {
  const events: any[] = [];
  for await (const event of run.events) events.push(event);
  return { events, durable: events.filter((event) => event.seq > 0), outcome: await run.outcome };
};

const remote = async (t: TestContext, script: ReadonlyArray<ScriptedMessage>, agent = billing()) => {
  const { backend, seen } = scriptedBackend(script, agent);
  const server = await serve(t, backend, { protocols: [agUi()] });
  const runtime = createThreadRuntime({ backend: createAgUiBackend({ url: `${server.url}/ag-ui` }), coalesceMs: 0 });
  return { seen, run: async (input: ThreadRunInput) => collect(await runtime.run("t1", input)) };
};

/** An agent that says exactly `runs`, one per request, and keeps what it was sent. */
const canned = async (t: TestContext, runs: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>, options: { readonly initialState?: unknown } = {}) => {
  const received: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    const events = runs[received.push(input) - 1]!;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end([": hello\n\n", ...events.map((event) => `data: ${JSON.stringify({ threadId: input.threadId, runId: input.runId, ...event })}\n\n`)].join(""));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const runtime = createThreadRuntime({ backend: createAgUiBackend({ url, ...options }), coalesceMs: 0 });
  return { received, runtime, run: async (input: ThreadRunInput) => collect(await runtime.run("t1", input)) };
};
const START = { type: "RUN_STARTED" };
const FINISH = { type: "RUN_FINISHED" };

test("its text, reasoning, calls, results and usage are the thread's", async (t) => {
  const { run, seen } = await remote(t, [
    { thinking: "Need it.", text: "Looking.", calls: [{ id: "c1", name: "lookup_invoice", input: { id: "4411" } }] },
    { text: "Paid." },
    { text: "In May." },
  ]);
  const { durable, events, outcome } = await run({ text: "Is 4411 paid?" });
  assert.equal(outcome.text, "Paid.");
  assert.deepEqual({ ...outcome.usage, cost_usd: 0 }, { input_tokens: 200, output_tokens: 40, cache_read_tokens: 80, cache_write_tokens: 20, cost_usd: 0 });
  const of = (type: string) => durable.filter((event) => event.type === type).map((event) => event.data);
  assert.deepEqual(of("agent.thinking").map((data) => data.text), ["Need it."]);
  assert.deepEqual(of("agent.message").map((data) => data.text), ["Looking.", "Paid."]);
  assert.deepEqual(of("agent.tool_use")[0].input, { id: "4411" });
  assert.equal(of("agent.tool_result")[0].output, '{"id":"4411","status":"paid"}');
  assert.ok(events.some((event) => event.type === "agent.message.delta"));
  await run({ text: "When?" });
  assert.equal(seen.length, 3, "the agent keeps its own thread: the same conversation is not replayed to it");
});

test("its approvals, questions and calls to caller tools park the thread, and answers go back", async (t) => {
  const refund = refundTool();
  const questions = [{ id: "env", header: "Target", question: "Which one?", options: [{ label: "staging" }, { label: "production" }] }];
  const { run, seen } = await remote(
    t,
    [
      { calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] },
      { calls: [{ id: "c2", name: "ask_user_question", input: { questions } }] },
      { calls: [{ id: "c3", name: "pick_color", input: { hint: "warm" } }] },
      { text: "All settled." },
    ],
    billing([refund.tool]),
  );
  const clientTools = [{ name: "pick_color", description: "Ask for a color", input_schema: { type: "object", properties: {} } }];
  const approval = (await run({ text: "Go", clientTools })).outcome.asks[0] as any;
  assert.deepEqual([approval.kind, approval.name, approval.input, approval.question, approval.tool_use_id], ["approval", "issue_refund", { id: "4411" }, "Refund invoice 4411?", "c1"]);
  const question = (await run({ replies: [{ type: "user.approval", ask_id: approval.ask_id, decision: "allow" }] })).outcome.asks[0] as any;
  assert.deepEqual(refund.refunded, ["4411"]);
  assert.deepEqual(question.questions[0].options.map((option: any) => option.label), ["staging", "production"]);
  const call = (await run({ replies: [{ type: "user.answer", ask_id: question.ask_id, text: "staging", answers: { env: "staging" } }] })).outcome.asks[0] as any;
  assert.deepEqual([call.kind, call.name, call.input], ["tool", "pick_color", { hint: "warm" }]);
  const { outcome } = await run({ replies: [{ type: "user.tool_result", ask_id: call.ask_id, content: "red", is_error: false }] });
  assert.equal(outcome.text, "All settled.");
  assert.match(seen[2]!.results[1]!.text, /staging/);
  assert.equal(seen[3]!.results[2]!.text, "red");
});

test("chunks, 0.x thinking and a closing snapshot read the same", async (t) => {
  const { run, received } = await canned(t, [
    [
      START,
      { type: "THINKING_START" },
      { type: "THINKING_TEXT_MESSAGE_START" },
      { type: "THINKING_TEXT_MESSAGE_CONTENT", delta: "Hm." },
      { type: "THINKING_TEXT_MESSAGE_END" },
      { type: "THINKING_END" },
      { type: "TEXT_MESSAGE_CHUNK", messageId: "m1", delta: "Hel" },
      { type: "TEXT_MESSAGE_CHUNK", delta: "lo" },
      { type: "TOOL_CALL_CHUNK", toolCallId: "c1", toolCallName: "search", delta: '{"q":' },
      { type: "TOOL_CALL_CHUNK", toolCallId: "c1", delta: '"x"}' },
      { type: "TOOL_CALL_RESULT", messageId: "r1", toolCallId: "c1", content: "found" },
      { type: "SOMETHING_NEW", anything: 1 },
      { type: "MESSAGES_SNAPSHOT", messages: [{ id: "u", role: "user", content: "Hi" }, { id: "m1", role: "assistant", content: "Hello" }, { id: "m2", role: "assistant", content: "Never streamed." }, { id: "a", role: "activity", activityType: "PLAN", content: {} }] },
      FINISH,
    ],
    [START, FINISH],
  ]);
  const { durable, outcome } = await run({ text: "Hi" });
  const texts = durable.filter((event) => ["agent.thinking", "agent.message", "agent.tool_use", "agent.tool_result"].includes(event.type)).map((event) => event.data.text ?? event.data.input ?? event.data.output);
  assert.deepEqual(texts, ["Hm.", "Hello", { q: "x" }, "found", "Never streamed."]);
  assert.equal(outcome.text, "Never streamed.");
  await run({ text: "Again" });
  assert.deepEqual(received[1].messages.map((message: any) => message.id).slice(0, 3), ["u", "m1", "m2"], "activity stays on the page");
  for (const field of ["tools", "context", "state", "forwardedProps"]) assert.ok(field in received[0], `0.x needs ${field}`);
});

test("an interrupt said as a custom event is asked and answered the same way", async (t) => {
  const interrupt = (id: string, value: unknown) => ({ type: "CUSTOM", name: "on_interrupt", value: typeof value === "string" ? value : JSON.stringify(value), rawEvent: { id } });
  const review = { action_requests: [{ name: "refund", args: { id: "1" }, description: "Refund 1?" }, { name: "refund", args: { id: "2" } }], review_configs: [] };
  const { run, received } = await canned(t, [
    [START, interrupt("i1", { message: "Which region?" }), FINISH],
    [START, interrupt("i2", review), FINISH],
    [START, interrupt("i3", "A?"), interrupt("i4", "B?"), FINISH],
    [START, { type: "TEXT_MESSAGE_CHUNK", messageId: "m", delta: "Done." }, FINISH],
  ]);
  const region = (await run({ text: "Go" })).outcome.asks[0] as any;
  assert.equal(region.question, "Which region?");
  const calls = (await run({ replies: [{ type: "user.answer", ask_id: region.ask_id, text: "eu" }] })).outcome.asks as any[];
  assert.deepEqual(received[1].forwardedProps, { command: { resume: "eu" } });
  assert.deepEqual(calls.map((ask) => [ask.kind, ask.name, ask.input]), [["approval", "refund", { id: "1" }], ["approval", "refund", { id: "2" }]]);
  const both = (await run({ replies: calls.map((ask, i) => ({ type: "user.approval" as const, ask_id: ask.ask_id, decision: i === 0 ? ("allow" as const) : ("deny" as const) })) })).outcome.asks;
  assert.deepEqual(received[2].forwardedProps, { command: { resume: { decisions: [{ type: "approve" }, { type: "reject" }] } } });
  const { outcome } = await run({ replies: both.map((ask) => ({ type: "user.answer" as const, ask_id: ask.ask_id, text: "ok" })) });
  assert.deepEqual(received[3].resume.map((entry: any) => [entry.interruptId, entry.payload]), [["i3", "ok"], ["i4", "ok"]]);
  assert.deepEqual(received[3].forwardedProps, {});
  assert.equal(outcome.text, "Done.");
});

test("a call proposed again after its approval is told once", async (t) => {
  const call = [{ type: "TOOL_CALL_CHUNK", toolCallId: "c1", toolCallName: "refund", delta: '{"id":"1"}' }];
  const { run } = await canned(t, [
    [START, ...call, { type: "RUN_FINISHED", outcome: { type: "interrupt", interrupts: [{ id: "i1", reason: "tool_call", toolCallId: "c1", message: "Refund 1?" }] } }],
    [START, ...call, { type: "TOOL_CALL_RESULT", messageId: "r1", toolCallId: "c1", content: "refunded" }, FINISH],
  ]);
  const first = await run({ text: "Refund 1" });
  assert.deepEqual((first.outcome.asks[0] as any).input, { id: "1" });
  const second = await run({ replies: [{ type: "user.approval", ask_id: first.outcome.asks[0]!.ask_id, decision: "allow" }] });
  assert.deepEqual([...first.durable, ...second.durable].filter((event) => /tool/.test(event.type)).map((event) => event.type), ["agent.tool_use", "agent.tool_result"]);
});

test("shared state follows the agent's snapshots and patches", async (t) => {
  const { run, received } = await canned(
    t,
    [[START, { type: "STATE_DELTA", delta: [{ op: "add", path: "/items/-", value: "b" }, { op: "replace", path: "/n", value: 2 }] }, { type: "STATE_DELTA", delta: [{ op: "remove", path: "/none" }] }, FINISH], [START, { type: "STATE_SNAPSHOT", snapshot: { fresh: true } }, FINISH], [START, FINISH]],
    { initialState: { items: ["a"], n: 1 } },
  );
  for (const text of ["1", "2", "3"]) await run({ text });
  assert.deepEqual(received.map((input) => input.state), [{ items: ["a"], n: 1 }, { items: ["a", "b"], n: 2 }, { fresh: true }]);
});

test("subagents are named, and their words are not the agent's", async (t) => {
  const subagentRunId = "s1";
  const { run } = await canned(t, [
    [
      START,
      { type: "SUBAGENT_STARTED", subagentRunId, name: "Researcher" },
      { type: "TEXT_MESSAGE_START", messageId: "x", role: "assistant", subagentRunId },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "x", delta: "inner", subagentRunId },
      { type: "TEXT_MESSAGE_END", messageId: "x" },
      { type: "SUBAGENT_FINISHED", subagentRunId, result: "Found it." },
      { type: "TEXT_MESSAGE_CHUNK", messageId: "m1", delta: "Done." },
      FINISH,
    ],
  ]);
  const { durable, outcome } = await run({ text: "Research" });
  assert.equal(outcome.text, "Done.");
  assert.deepEqual(durable.filter((event) => event.type === "agent.message").map((event) => event.data.text), ["Done."]);
  assert.deepEqual(durable.filter((event) => event.type === "agent.subagent").map((event) => [event.data.title, event.data.status, event.data.summary]), [["Researcher", "running", undefined], ["Researcher", "completed", "Found it."]]);
});

test("a run that fails, stops short or breaks the protocol fails the turn and says why", async (t) => {
  const cases: ReadonlyArray<readonly [ReadonlyArray<Record<string, unknown>>, string]> = [
    [[START, { type: "RUN_ERROR", message: "No quota.", code: "quota" }], "quota"],
    [[START, { type: "TEXT_MESSAGE_CHUNK", messageId: "m", delta: "Half" }], "transport_failed"],
    [[START, { type: "TEXT_MESSAGE_CONTENT", messageId: "ghost", delta: "?" }, FINISH], "protocol_error"],
    [[START, { type: "TEXT_MESSAGE_START", messageId: "m" }, FINISH], "protocol_error"],
    [[START, FINISH, { type: "RUN_ERROR", message: "Lost it while flushing." }], "agent_failed"],
  ];
  for (const [events, code] of cases) {
    const { outcome } = await (await canned(t, [events])).run({ text: "Go" });
    assert.deepEqual([outcome.status, outcome.error?.code], ["failed", code]);
  }
  const runtime = createThreadRuntime({ backend: createAgUiBackend({ url: "http://127.0.0.1:9/" }) });
  assert.equal((await collect(await runtime.run("t1", { text: "Go" }))).outcome.status, "failed");
});

test("AG-UI's own conformance streams end the way the specification says", async () => {
  const { streams } = JSON.parse(readFileSync(new URL("./fixtures/ag-ui-1.0-streams.json", import.meta.url), "utf8"));
  assert.ok(streams.length > 60);
  for (const { name, outcome: expected, stream } of streams) {
    const body = stream.map((event: unknown) => `data: ${JSON.stringify(event)}\n\n`).join("");
    const runtime = createThreadRuntime({ backend: createAgUiBackend({ url: "http://agent.test/", fetch: async () => new Response(body) }), coalesceMs: 0 });
    const { outcome } = await collect(await runtime.run("t1", { text: "Go" }));
    // A stream the reader accepts may still report that its run failed.
    const failed = expected === "failed" || stream.at(-1).type === "RUN_ERROR";
    assert.equal(outcome.status === "failed", failed, `${name}: ${outcome.status} ${outcome.error?.message ?? ""}`);
    if (expected === "failed") assert.equal(outcome.error?.code, "protocol_error", name);
  }
});

test("JSON Patch changes a copy, all or nothing", () => {
  const value = { a: [1, 2], "x/y": { "~": 1 } };
  assert.deepEqual(applyJsonPatch(value, [{ op: "move", from: "/a/0", path: "/b" }, { op: "copy", from: "/x~1y", path: "/c" }, { op: "test", path: "/x~1y/~0", value: 1 }]), { a: [2], b: 1, c: { "~": 1 }, "x/y": { "~": 1 } });
  assert.deepEqual(value, { a: [1, 2], "x/y": { "~": 1 } });
  for (const patch of [[{ op: "test", path: "/a", value: [2] }], [{ op: "add", path: "/a/9", value: 1 }], [{ op: "replace", path: "/nope", value: 1 }], [{ op: "add", path: "a", value: 1 }], {}]) {
    assert.throws(() => applyJsonPatch(value, patch), { code: "patch_invalid" });
  }
  const polluted = applyJsonPatch({}, [{ op: "add", path: "/__proto__", value: { bad: true } }]) as any;
  assert.equal(({} as any).bad, undefined);
  assert.equal(Object.getPrototypeOf(polluted), Object.prototype);
});

const ask = (value: unknown) => [START, { type: "CUSTOM", name: "on_interrupt", value }, FINISH];
const says = (text: string) => [START, { type: "TEXT_MESSAGE_START", messageId: text, role: "assistant" }, { type: "TEXT_MESSAGE_CONTENT", messageId: text, delta: text }, { type: "TEXT_MESSAGE_END", messageId: text }, FINISH];

test("a client that posts its whole conversation with an answer does not start the task again", async (t) => {
  const { run, received } = await canned(t, [ask("Which region?"), says("Deployed."), ask("Which region?"), says("Deployed."), says("Told Bob.")]);
  const answer = (first: Awaited<ReturnType<typeof run>>) => [{ type: "user.answer" as const, ask_id: first.outcome.asks[0]!.ask_id, text: "EU" }];
  const parked = await run({ text: "Deploy it", history: [] });
  const { outcome } = await run({ text: "Deploy it", history: [], replies: answer(parked) });
  assert.equal(outcome.text, "Deployed.");
  assert.equal(received.length, 2);

  const history = [{ role: "user" as const, text: "Deploy it" }, { role: "assistant" as const, text: "Deployed." }];
  const again = await run({ text: "Deploy it", history });
  const both = await run({ text: "And tell Bob", history: [...history, { role: "user", text: "Deploy it" }], replies: answer(again) });
  assert.equal(both.outcome.text, "Told Bob.", "a new message beside the answer is still heard, in the same run");
  assert.equal(received.at(-1).messages.at(-1).content, "And tell Bob");
});

test("an answer's numbers and yeses go back as the agent's schema types them", async (t) => {
  const responseSchema = { type: "object", properties: { region: { type: "string" }, count: { type: "integer" }, urgent: { type: "boolean" }, ports: { type: "array", items: { type: "integer" } } } };
  const { run, received } = await canned(t, [[START, { type: "RUN_FINISHED", outcome: { type: "interrupt", interrupts: [{ id: "i1", reason: "input_required", responseSchema }] } }], says("Done.")]);
  const { outcome } = await run({ text: "Deploy it" });
  const values = { region: "eu", count: 3, urgent: true, ports: [80, 443] };
  await run({ replies: [questionReply(outcome.asks[0] as QuestionAsk, values)] });
  assert.deepEqual(received[1].resume[0].payload, values);
});

test("an edited conversation keeps the shared state and the usage so far", async (t) => {
  const usage = [{ inputTokens: 10, outputTokens: 1 }];
  const { run, received } = await canned(t, [[START, { type: "STATE_SNAPSHOT", snapshot: { step: 2 } }, { ...FINISH, usage }], [START, { ...FINISH, usage }]]);
  await run({ text: "First", history: [] });
  const { durable } = await run({ text: "Edited", history: [] });
  assert.deepEqual(received[1].messages.map((message: any) => message.content), ["Edited"]);
  assert.deepEqual(received[1].state, { step: 2 });
  assert.equal(durable.findLast((event) => event.type === "session.usage")!.data.input_tokens, 20);
});

test("a call a stopped turn left open is closed before the agent reads it again", async (t) => {
  const call = [{ type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "pick_color" }, { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: "{}" }, { type: "TOOL_CALL_END", toolCallId: "c1" }];
  const { run, runtime, received } = await canned(t, [[START, ...call, FINISH], says("Fine.")]);
  const clientTools = [{ name: "pick_color", description: "", input_schema: { type: "object", properties: {} } }];
  assert.equal((await run({ text: "Pick one", clientTools })).outcome.status, "requires_action");
  await runtime.interrupt("t1");
  await run({ text: "Never mind", clientTools });
  const messages: any[] = received[1].messages;
  assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "tool", "user"]);
  assert.equal(messages[2].toolCallId, "c1");
});
