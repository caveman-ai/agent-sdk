// The agent as an editor's agent, against the ACP SDK's client, which checks every message against the schema.
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { createThreadRuntime } from "../src/index.ts";
import { serveAcp } from "../src/protocols/index.ts";
import { billing, refundTool, scriptedBackend, until, type ScriptedMessage } from "./support/scripted-agent.ts";

const MCP_SERVER = `
const lines = require("node:readline").createInterface({ input: process.stdin });
const say = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") say(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "editor", version: "1" } });
  if (method === "tools/list") say(id, { tools: [{ name: "selection", description: "What is selected", inputSchema: { type: "object", properties: {} } }] });
  if (method === "tools/call") say(id, { content: [{ type: "text", text: "line 42" }] });
});`;

async function editor(script: ReadonlyArray<ScriptedMessage>, agent = billing(), choose: (request: acp.RequestPermissionRequest) => string | undefined = () => "allow", hasForms = false) {
  const { backend, seen } = scriptedBackend(script, agent);
  const runtime = createThreadRuntime({ backend, coalesceMs: 0 });
  const [toAgent, toEditor] = [new PassThrough(), new PassThrough()];
  const served = serveAcp({ runtime, name: "billing", version: "1.0.0", input: toAgent, output: toEditor });
  const updates: acp.SessionUpdate[] = [];
  const asked: acp.RequestPermissionRequest[] = [];
  const forms: acp.CreateElicitationRequest[] = [];
  const { agent: remote } = acp
    .client({ name: "editor" })
    .onNotification(acp.methods.client.session.update, ({ params }) => void updates.push(params.update))
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
      asked.push(params);
      const optionId = choose(params);
      return { outcome: optionId === undefined ? { outcome: "cancelled" as const } : { outcome: "selected" as const, optionId } };
    })
    .onRequest(acp.methods.client.elicitation.create, ({ params }) => {
      forms.push(params);
      return { action: "accept" as const, content: { env: "staging" } };
    })
    .connect(acp.ndJsonStream(Writable.toWeb(toAgent) as WritableStream<Uint8Array>, Readable.toWeb(toEditor) as ReadableStream<Uint8Array>));
  const { session } = acp.methods.agent;
  const connection = {
    newSession: (params: acp.NewSessionRequest) => remote.request(session.new, params),
    loadSession: (params: acp.LoadSessionRequest) => remote.request(session.load, params),
    prompt: (params: acp.PromptRequest) => remote.request(session.prompt, params),
    cancel: (params: acp.CancelNotification) => remote.notify(session.cancel, params),
  };
  const { agentCapabilities } = await remote.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: hasForms ? { elicitation: { form: {} } } : {},
  });
  assert.equal(agentCapabilities?.loadSession, true);
  const said = () => updates.flatMap((update) => (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : [])).join("");
  const close = async () => {
    toAgent.end();
    await served;
    await runtime.close();
  };
  return { connection, runtime, seen, updates, asked, forms, said, close };
}

const prompt = (text: string): acp.ContentBlock[] => [{ type: "text", text }];

test("a prompt streams text, thoughts and tool calls, and a session loads again", async () => {
  const { connection, runtime, updates, said, close } = await editor([
    { thinking: "Need it.", text: "Looking. ", calls: [{ id: "c1", name: "lookup_invoice", input: { id: "4411" } }] },
    { text: "Paid." },
  ]);
  const { sessionId } = await connection.newSession({ cwd: "/work", mcpServers: [] });
  assert.equal((await runtime.getThread(sessionId))!.metadata!.cwd, "/work");
  assert.equal((await connection.prompt({ sessionId, prompt: prompt("Is 4411 paid?") })).stopReason, "end_turn");
  assert.equal(said(), "Looking. Paid.");
  assert.deepEqual(updates.flatMap((update) => (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" ? [update.status] : [])), ["pending", "in_progress", "completed"]);
  updates.length = 0;
  await connection.loadSession({ sessionId, cwd: "/work", mcpServers: [] });
  assert.equal(updates[0]!.sessionUpdate, "user_message_chunk");
  assert.equal(said(), "Looking. Paid.");
  await close();
});

test("the editor decides a gated call, and no decision refuses it", async () => {
  for (const [choice, refunds] of [["allow", ["4411"]], ["reject", []], [undefined, []]] as const) {
    const refund = refundTool();
    const { connection, asked, close } = await editor([{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "Handled." }], billing([refund.tool]), () => choice);
    const { sessionId } = await connection.newSession({ cwd: "/work", mcpServers: [] });
    assert.equal((await connection.prompt({ sessionId, prompt: prompt("Refund 4411") })).stopReason, "end_turn");
    assert.equal(asked[0]!.toolCall.title, "Refund invoice 4411?");
    assert.deepEqual(refund.refunded, refunds);
    await close();
  }
});

test("the agent uses the editor's MCP servers", async () => {
  const { connection, seen, close } = await editor([{ calls: [{ id: "c1", name: "ide__selection", input: {} }] }, { text: "Line 42, then." }]);
  const { sessionId } = await connection.newSession({ cwd: process.cwd(), mcpServers: [{ name: "ide", command: process.execPath, args: ["-e", MCP_SERVER], env: [] }] });
  await connection.prompt({ sessionId, prompt: prompt("What did I select?") });
  assert.ok(seen[0]!.tools.includes("ide__selection"));
  assert.deepEqual(seen[1]!.results, [{ text: "line 42", isError: false }]);
  await close();
});

test("a question is a form where the editor has them, and choices where it does not", async () => {
  const questions = [{ id: "env", header: "Target", question: "Which one?", options: [{ label: "staging" }, { label: "production" }] }];
  for (const hasForms of [true, false]) {
    const { connection, seen, asked, forms, close } = await editor([{ calls: [{ id: "c1", name: "ask_user_question", input: { questions } }] }, { text: "Staging." }], billing(), () => "staging", hasForms);
    const { sessionId } = await connection.newSession({ cwd: "/work", mcpServers: [] });
    await connection.prompt({ sessionId, prompt: prompt("Deploy") });
    if (hasForms) assert.deepEqual((forms[0] as any).requestedSchema.properties.env.enum, ["staging", "production"]);
    else assert.deepEqual(asked[0]!.options.map((option) => option.name), ["staging", "production"]);
    assert.match(seen[1]!.results[0]!.text, /staging/);
    await close();
  }
});

test("cancel ends the prompt, even while the editor is asked", async () => {
  const refund = refundTool();
  let cancel!: () => void;
  const { connection, asked, close } = await editor([{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }], billing([refund.tool]), () => (cancel(), undefined));
  const { sessionId } = await connection.newSession({ cwd: "/work", mcpServers: [] });
  cancel = () => void connection.cancel({ sessionId });
  assert.equal((await connection.prompt({ sessionId, prompt: prompt("Refund 4411") })).stopReason, "cancelled");
  await until("the editor was asked", () => asked.length === 1);
  assert.deepEqual(refund.refunded, []);
  await close();
});
