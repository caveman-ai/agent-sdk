// AG-UI against its own client: @ag-ui/client enforces and verifies every stream. It fails a run that breaks the
// protocol, and warns of anything the protocol does not describe; here a warning is a failure too.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { HttpAgent, type RunAgentParameters } from "@ag-ui/client";
import { type BaseEvent, type Message, type RunFinishedEvent } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { agUi } from "../src/protocols/index.ts";
import { billing, refundTool, scriptedBackend, serve, type ScriptedMessage } from "./support/scripted-agent.ts";

const warnings: unknown[][] = [];
console.warn = (...args) => void warnings.push(args);
test.afterEach(() => assert.deepEqual(warnings.splice(0), []));

const start = (t: TestContext, script: ReadonlyArray<ScriptedMessage>, agent = billing()) => {
  const { backend, seen } = scriptedBackend(script, agent);
  return serve(t, backend, { protocols: [agUi()] }).then((server) => Object.assign(server, { seen }));
};

async function run(agent: HttpAgent, params: RunAgentParameters = {}) {
  const events: BaseEvent[] = [];
  await agent.runAgent(params, { onEvent: ({ event }) => void events.push(event) });
  for (const event of events) EventSchemas.parse(event);
  const finished = events.at(-1) as RunFinishedEvent;
  return { events, types: events.map((event) => event.type as string), outcome: finished.outcome as any, finished: finished as any };
}

const say = (agent: HttpAgent, content: string) => agent.addMessage({ id: crypto.randomUUID(), role: "user", content });
const colorTool = { name: "pick_color", description: "Ask the page for a color", parameters: { type: "object", properties: { hint: { type: "string" } } } };

test("streams reasoning, text, tool calls, results and usage", async (t) => {
  const server = await start(t, [
    { thinking: "Need the invoice.", text: "Let me look.", calls: [{ id: "c1", name: "lookup_invoice", input: { id: "4411" } }] },
    { text: "It is paid." },
  ]);
  const agent = new HttpAgent({ url: `${server.url}/ag-ui`, threadId: "t1" });
  say(agent, "Is 4411 paid?");
  const { types, outcome, finished } = await run(agent);
  assert.equal(types[0], "RUN_STARTED");
  for (const type of ["REASONING_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT", "TOOL_CALL_ARGS", "TOOL_CALL_RESULT"]) assert.ok(types.includes(type), type);
  assert.equal(outcome.type, "success");
  assert.deepEqual(finished.usage[0], { inputTokens: 300, outputTokens: 40, totalTokens: 340, cachedInputTokens: 80, cacheWriteInputTokens: 20 });

  const said = agent.messages.filter((m) => m.role === "assistant");
  assert.equal(said[0]!.content, "Let me look.");
  assert.deepEqual(said[0]!.toolCalls?.map((call) => [call.function.name, JSON.parse(call.function.arguments)]), [["lookup_invoice", { id: "4411" }]]);
  assert.equal(said.at(-1)!.content, "It is paid.");
  assert.deepEqual(JSON.parse(agent.messages.find((m) => m.role === "tool")!.content as string), { id: "4411", status: "paid" });
});

test("keeps the conversation over runs, and follows an edited one", async (t) => {
  const server = await start(t, [{ text: "One." }, { text: "Two." }, { text: "Edited." }]);
  const agent = new HttpAgent({ url: `${server.url}/ag-ui`, threadId: "t1" });
  say(agent, "First");
  await run(agent);
  say(agent, "Second");
  await run(agent);
  assert.deepEqual(server.seen[1]!.users.map((text) => text.trim()), ["First", "Second"]);
  agent.setMessages([{ id: "e1", role: "user", content: "First, edited" }]);
  await run(agent);
  assert.deepEqual(server.seen[2]!.users.map((text) => text.trim()), ["First, edited"]);
});

test("a gated call interrupts, and a resume approves or refuses it", async (t) => {
  for (const approved of [true, false]) {
    const refund = refundTool();
    const server = await start(t, [{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "Handled." }], billing([refund.tool]));
    const agent = new HttpAgent({ url: `${server.url}/ag-ui`, threadId: "t1" });
    say(agent, "Refund 4411");
    const first = await run(agent);
    assert.equal(first.outcome.type, "interrupt");
    const [interrupt] = first.outcome.interrupts;
    assert.equal(interrupt.reason, "tool_call");
    assert.equal(interrupt.toolCallId, "c1");
    assert.equal(interrupt.message, "Refund invoice 4411?");
    assert.ok(Date.parse(interrupt.expiresAt) > Date.now());
    assert.deepEqual(refund.refunded, []);

    const second = await run(agent, { resume: [{ interruptId: interrupt.id, status: "resolved", payload: { approved } }] });
    assert.equal(second.outcome.type, "success");
    assert.deepEqual(refund.refunded, approved ? ["4411"] : []);
    assert.ok(!second.types.includes("TOOL_CALL_START"), "the call is not proposed twice");
    assert.equal(second.events.filter((event) => event.type === "TOOL_CALL_RESULT").length, 1);
  }
});

test("a frontend tool ends the run pending, and its result continues it", async (t) => {
  const server = await start(t, [{ text: "Pick one.", calls: [{ id: "c1", name: "pick_color", input: { hint: "warm" } }] }, { text: "Red it is." }]);
  const agent = new HttpAgent({ url: `${server.url}/ag-ui`, threadId: "t1" });
  say(agent, "Paint it");
  const first = await run(agent, { tools: [colorTool] });
  assert.deepEqual(first.outcome, { type: "success", pendingToolCallIds: ["c1"] });
  assert.ok(server.seen[0]!.tools.includes("pick_color"));
  assert.ok(!first.types.includes("TOOL_CALL_RESULT"));

  agent.addMessage({ id: "r1", role: "tool", toolCallId: "c1", content: "red" });
  const second = await run(agent, { tools: [colorTool] });
  assert.ok(!second.types.includes("TOOL_CALL_RESULT"), "the application's result is its own to say");
  assert.deepEqual(server.seen[1]!.results, [{ text: "red", isError: false }]);
  assert.equal(agent.messages.at(-1)!.content, "Red it is.");
});

test("a later call is not shown until it is really made", async (t) => {
  const refund = refundTool();
  const server = await start(t,
    [{ calls: [{ id: "c1", name: "issue_refund", input: { id: "1" } }, { id: "c2", name: "issue_refund", input: { id: "2" } }] }, { text: "Both handled." }],
    billing([refund.tool]),
  );
  const agent = new HttpAgent({ url: `${server.url}/ag-ui`, threadId: "t1" });
  say(agent, "Refund both");
  const shown = (events: BaseEvent[]) => events.filter((event) => event.type === "TOOL_CALL_START").map((event: any) => event.toolCallId);
  const first = await run(agent);
  assert.deepEqual(shown(first.events), ["c1"]);
  const second = await run(agent, { resume: [{ interruptId: first.outcome.interrupts[0].id, status: "resolved", payload: { approved: true } }] });
  assert.deepEqual(shown(second.events), ["c2"]);
  const third = await run(agent, { resume: [{ interruptId: second.outcome.interrupts[0].id, status: "cancelled" }] });
  assert.equal(third.outcome.type, "success");
  assert.deepEqual(refund.refunded, ["1"]);
});

test("a question interrupts with a schema of its answers", async (t) => {
  const questions = [{ id: "env", header: "Target", question: "Which one?", options: [{ label: "staging" }, { label: "production" }] }];
  const server = await start(t, [{ calls: [{ id: "c1", name: "ask_user_question", input: { questions } }] }, { text: "Staging, then." }]);
  const agent = new HttpAgent({ url: `${server.url}/ag-ui`, threadId: "t1" });
  say(agent, "Deploy");
  const [interrupt] = (await run(agent)).outcome.interrupts;
  assert.equal(interrupt.reason, "input_required");
  assert.deepEqual(interrupt.responseSchema.properties.env.examples, ["staging", "production"]);
  await run(agent, { resume: [{ interruptId: interrupt.id, status: "resolved", payload: { env: "staging" } }] });
  assert.match(server.seen[1]!.results[0]!.text, /staging/);
});

test("context, system messages and state ground the run", async (t) => {
  const server = await start(t, [{ text: "Hi Ada." }]);
  const agent = new HttpAgent({ url: `${server.url}/ag-ui`, threadId: "t1", initialState: { page: "invoices" }, initialMessages: [{ id: "s", role: "system", content: "Be brief." }] as Message[] });
  say(agent, "Hello");
  await run(agent, { context: [{ description: "User", value: "Ada" }] });
  const request = server.seen[0]!.users.join("\n");
  for (const expected of ["Be brief.", "User:\nAda", '{"page":"invoices"}']) assert.ok(request.includes(expected), expected);
});

test("a thread waiting on an answer opens the stream with RUN_ERROR; malformed input never opens one", async (t) => {
  const refund = refundTool();
  const server = await start(t, [{ calls: [{ id: "c1", name: "issue_refund", input: { id: "1" } }] }], billing([refund.tool]));
  const agent = new HttpAgent({ url: `${server.url}/ag-ui`, threadId: "t1" });
  say(agent, "Refund 1");
  await run(agent);
  const post = (body: unknown) => fetch(`${server.url}/ag-ui`, { method: "POST", body: JSON.stringify(body) });
  const messages = [{ id: "1", role: "user", content: "Hello?" }];
  const frames = await (await post({ threadId: "t1", runId: "r2", messages })).text();
  assert.match(frames, /^data: \{"type":"RUN_ERROR".*"code":"asks_open"\}\n\n$/);
  assert.equal((await post({ threadId: "t1", messages })).status, 400);
  assert.equal((await post({ threadId: "../etc", runId: "r", messages })).status, 200);
  assert.equal((await fetch(`${server.url}/ag-ui`)).status, 405);
});
