// The agent as an MCP server, against the MCP SDK's client, which checks structured results against their schema.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mcp } from "../src/protocols/index.ts";
import { billing, lookupInvoice, refundTool, scriptedBackend, serve, until, type ScriptedMessage } from "./support/scripted-agent.ts";

const start = async (t: TestContext, script: ReadonlyArray<ScriptedMessage>, agent = billing()) => {
  const { backend, seen } = scriptedBackend(script, agent);
  const server = await serve(t, backend, { protocols: [mcp({ name: "billing", description: "Answers billing questions." })] });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`)));
  t.after(() => client.close());
  await client.listTools();
  return { ...server, client, seen };
};

const call = async (client: Client, name: string, args: Record<string, unknown>, options = {}) => (await client.callTool({ name, arguments: args }, undefined, options)) as any;

test("a call runs the agent, tells progress, and goes on by thread", async (t) => {
  const { client, seen } = await start(t, [{ calls: [{ id: "c1", name: "lookup_invoice", input: { id: "4411" } }] }, { text: "It is paid." }, { text: "In May." }]);
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["billing", "billing_answer"]);
  const progress: string[] = [];
  const first = await call(client, "billing", { message: "Is 4411 paid?" }, { onprogress: ({ message }: { message: string }) => progress.push(message) });
  assert.equal(first.structuredContent.status, "completed");
  assert.equal(first.structuredContent.text, "It is paid.");
  assert.deepEqual(progress, ["Using lookup_invoice"]);
  await call(client, "billing", { message: "When?", thread_id: first.structuredContent.thread_id });
  assert.ok(seen[2]!.users.some((text) => text.includes("Is 4411 paid?")));
});

test("what the agent asks comes back as asks, and the answer tool goes on", async (t) => {
  for (const approved of [true, undefined]) {
    const refund = refundTool();
    const { client } = await start(t, [{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "Handled." }], billing([refund.tool]));
    const { structuredContent: asked } = await call(client, "billing", { message: "Refund 4411" });
    assert.equal(asked.status, "requires_action");
    assert.equal(asked.asks[0].question, "Refund invoice 4411?");
    const done = await call(client, "billing_answer", { thread_id: asked.thread_id, answers: [{ ask_id: asked.asks[0].ask_id, ...(approved === undefined ? {} : { approved }) }] });
    assert.equal(done.structuredContent.text, "Handled.");
    assert.deepEqual(refund.refunded, approved === true ? ["4411"] : [], "no word on it is not a yes");
  }
});

test("questions asked together are answered one by one", async (t) => {
  const questions = [{ id: "region", header: "Region", question: "Which region?", options: [{ label: "EU" }, { label: "US" }] }, { id: "channels", header: "Channels", question: "Which channels?", multi_select: true, options: [{ label: "beta" }, { label: "stable" }] }];
  const { client, seen } = await start(t, [{ calls: [{ id: "c1", name: "ask_user_question", input: { questions } }] }, { text: "Set." }]);
  const { structuredContent: asked } = await call(client, "billing", { message: "Set it up" });
  assert.deepEqual(asked.asks[0].questions.map((question: any) => question.id), ["region", "channels"]);
  const answer = (answers: unknown) => call(client, "billing_answer", { thread_id: asked.thread_id, answers: [{ ask_id: asked.asks[0].ask_id, answers }] });
  for (const mistaken of [{ zone: "EU" }, { region: "EU", zone: "EU" }, {}]) {
    const refused = await answer(mistaken);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /region, channels/, "says what would be right, and the question stays open");
  }
  await answer({ region: "EU", channels: ["beta", "stable"] });
  const told = seen[1]!.results[0]!.text;
  assert.match(told, /region[^]*EU[^]*channels[^]*beta[^]*stable/);
  assert.doesNotMatch(told, /EU, beta/);
});

test("a mistake is a result the calling model can read", async (t) => {
  const { client } = await start(t, []);
  assert.match((await call(client, "billing_answer", { thread_id: "nope", answers: [] })).content[0].text, /not found/i);
  assert.equal((await call(client, "billing", { message: " " })).isError, true);
});

test("canceling the request interrupts the agent", async (t) => {
  let started = false;
  const slow = { ...lookupInvoice, name: "slow", call: () => ((started = true), new Promise<never>(() => undefined)) };
  const { client, runtime } = await start(t, [{ calls: [{ id: "c1", name: "slow", input: { id: "1" } }] }], billing([{ ...slow, call: () => ((started = true), new Promise((resolve) => setTimeout(() => resolve({ content: "late", isError: false }), 200))) }]));
  const controller = new AbortController();
  const pending = call(client, "billing", { message: "Go", thread_id: "t1" }, { signal: controller.signal });
  await until("the tool runs", () => started);
  controller.abort();
  await assert.rejects(pending);
  let stop: string | null = null;
  runtime.subscribe("t1", (event) => void (event.type === "turn.terminal" && (stop = event.data.stop_reason)));
  await until("the turn is interrupted", () => stop !== null);
  assert.equal(stop, "interrupted");
});

test("a web page of another origin is refused", async (t) => {
  const { url } = await start(t, []);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal((await fetch(`${url}/mcp`, { method: "POST", headers: { origin: "https://evil.example" }, body })).status, 403);
  assert.equal((await fetch(`${url}/mcp`, { method: "POST", body })).status, 200);
});
