// A2A against its own SDK's clients, 1.0 and 0.3, found through the agent card the way another agent finds it.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { TaskState, Role, type StreamResponse, type Task } from "@a2a-js/sdk";
import { ClientFactory, type Client } from "@a2a-js/sdk/client";
import { A2AClient } from "@a2a-js/sdk-v0_3/client";
import { a2a } from "../src/protocols/index.ts";
import { billing, refundTool, scriptedBackend, serve, type ScriptedMessage } from "./support/scripted-agent.ts";

const start = async (t: TestContext, script: ReadonlyArray<ScriptedMessage>, agent = billing()) => {
  const { backend, seen } = scriptedBackend(script, agent);
  const server = await serve(t, backend, (url) => ({ protocols: [a2a({ name: "billing", description: "Answers billing questions.", version: "2.1.0", url })] }));
  return { ...server, seen, client: (await new ClientFactory().createFromUrl(server.url)) as Client };
};

const message = (text: string, ids: { taskId?: string; contextId?: string } = {}, data?: unknown) => ({
  tenant: "",
  configuration: undefined,
  metadata: undefined,
  message: {
    messageId: crypto.randomUUID(),
    role: Role.ROLE_USER,
    contextId: ids.contextId ?? "",
    taskId: ids.taskId ?? "",
    parts: [{ content: data === undefined ? { $case: "text" as const, value: text } : { $case: "data" as const, value: data }, metadata: undefined, filename: "", mediaType: "" }],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  },
});

const text = (task: Task) => task.artifacts.flatMap((artifact) => artifact.parts).map((part) => (part.content?.$case === "text" ? part.content.value : "")).join("|");
const send = async (client: Client, ...args: Parameters<typeof message>) => (await client.sendMessage(message(...args))) as unknown as Task;

test("the card says who it is and where, and a message runs a task", async (t) => {
  const { client, seen } = await start(t, [{ text: "It is paid." }, { text: "In May." }]);
  const card = await client.getAgentCard();
  assert.equal(card.name, "billing");
  assert.equal(card.supportedInterfaces[0]!.protocolVersion, "1.0");

  const task = await send(client, "Is 4411 paid?");
  assert.equal(task.status!.state, TaskState.TASK_STATE_COMPLETED);
  assert.equal(text(task), "It is paid.");

  const next = await send(client, "When?", { contextId: task.contextId });
  assert.notEqual(next.id, task.id);
  assert.deepEqual(seen[1]!.users.map((user) => user.trim()), ["Is 4411 paid?", "When?"]);
  const again = await client.getTask({ tenant: "", id: task.id });
  assert.equal(text(again), "It is paid.", "an earlier task keeps its own answer");
});

test("streams the task as it works", async (t) => {
  const { client } = await start(t, [{ text: "Let me look.", calls: [{ id: "c1", name: "lookup_invoice", input: { id: "4411" } }] }, { text: "It is paid." }]);
  const frames: StreamResponse[] = [];
  for await (const frame of client.sendMessageStream(message("Is 4411 paid?"))) frames.push(frame);
  const kinds = frames.map((frame) => frame.payload!.$case);
  assert.equal(kinds[0], "task");
  assert.equal(kinds.at(-1), "statusUpdate");
  const chunks = frames.flatMap((frame) => (frame.payload?.$case === "artifactUpdate" ? [frame.payload.value] : []));
  assert.equal(chunks.map((chunk) => (chunk.artifact!.parts[0]!.content as any).value).join(""), "Let me look.It is paid.");
  const last = frames.at(-1)!.payload!.value as any;
  assert.equal(last.status.state, TaskState.TASK_STATE_COMPLETED);
});

test("an approval is input the task waits for: only a plain yes allows it", async (t) => {
  for (const [reply, allowed] of [[["yes"], true], [[" Approved!\n"], true], [["yes, but only half of it"], false], [[`yes${" ".repeat(200_000)}x`], false], [["", { approved: true }], true]] as const) {
    const refund = refundTool();
    const { client } = await start(t, [{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "Handled." }], billing([refund.tool]));
    const task = await send(client, "Refund 4411");
    assert.equal(task.status!.state, TaskState.TASK_STATE_INPUT_REQUIRED);
    const asked = task.status!.message!.parts;
    assert.deepEqual(asked[0]!.content, { $case: "text", value: "Refund invoice 4411?" });
    assert.equal((asked[1]!.content as any).value.tool, "issue_refund");
    const sent = performance.now();
    const done = await send(client, reply[0], { taskId: task.id, contextId: task.contextId }, reply[1]);
    assert.ok(performance.now() - sent < 5_000, "a long answer is read as fast as a short one");
    assert.equal(done.id, task.id, "the same task goes on");
    assert.equal(done.status!.state, TaskState.TASK_STATE_COMPLETED);
    assert.deepEqual(refund.refunded, allowed ? ["4411"] : []);
  }
});

test("canceling stops the task", async (t) => {
  const refund = refundTool();
  const { client } = await start(t, [{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }], billing([refund.tool]));
  const task = await send(client, "Refund 4411");
  const canceled = await client.cancelTask({ tenant: "", id: task.id, metadata: undefined });
  assert.equal(canceled.status!.state, TaskState.TASK_STATE_CANCELED);
  assert.deepEqual(refund.refunded, []);
  await assert.rejects(client.cancelTask({ tenant: "", id: task.id, metadata: undefined }));
});

test("says what it does not speak", async (t) => {
  const { url } = await start(t, []);
  const post = async (body: unknown, version?: string) =>
    (await (await fetch(`${url}/a2a`, { method: "POST", headers: version === undefined ? {} : { "a2a-version": version }, body: JSON.stringify(body) })).json()) as any;
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "SendMessage" }, "2.0")).error.code, -32009);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "Nope" }, "1.0")).error.code, -32601);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "a~b" } }, "1.0")).error.code, -32001);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: {} }, "1.0")).error.code, -32602);
});

test("a 0.3 client reads the same card and runs the same tasks", async (t) => {
  const refund = refundTool();
  const { url } = await start(t, [{ text: "Refunding.", calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "Refunded." }, { text: "Yes." }], billing([refund.tool]));
  const client = await A2AClient.fromCardUrl(`${url}/.well-known/agent-card.json`);
  const say = (text: string, ids = {}) => ({ message: { kind: "message" as const, messageId: crypto.randomUUID(), role: "user" as const, parts: [{ kind: "text" as const, text }], ...ids } });

  const { result: task } = (await client.sendMessage(say("Refund 4411"))) as any;
  assert.deepEqual([task.kind, task.status.state, task.status.message.role, task.status.message.parts[0]], ["task", "input-required", "agent", { kind: "text", text: "Refund invoice 4411?" }]);
  const { result: done } = (await client.sendMessage(say("yes", { taskId: task.id, contextId: task.contextId }))) as any;
  assert.equal(done.status.state, "completed");
  assert.deepEqual(done.artifacts.map((artifact: any) => artifact.parts), [[{ kind: "text", text: "Refunding." }], [{ kind: "text", text: "Refunded." }]]);
  assert.deepEqual(refund.refunded, ["4411"]);

  const frames: any[] = [];
  for await (const frame of client.sendMessageStream(say("Sure?", { contextId: task.contextId }))) frames.push(frame);
  assert.deepEqual([frames[0].kind, frames.at(-1).kind, frames.at(-1).final], ["task", "status-update", true]);
  assert.equal(frames.filter((frame) => frame.kind === "artifact-update").map((frame) => frame.artifact.parts[0].text).join(""), "Yes.");
  assert.equal(((await client.getTask({ id: task.id })) as any).result.status.state, "completed");
});

test("anyone may read the card, and it says what to sign in with; the agent itself stays closed", async (t) => {
  const { backend } = scriptedBackend([{ text: "It is paid." }]);
  const { url } = await serve(t, backend, (url) => ({ authToken: "secret", protocols: [a2a({ name: "billing", description: "Billing.", version: "1.0.0", url, bearerAuth: true })] }));
  const card = (await (await fetch(`${url}/.well-known/agent-card.json`)).json()) as any;
  assert.equal(card.securitySchemes.bearer.httpAuthSecurityScheme.scheme, "Bearer");
  const task = (headers: Record<string, string>) =>
    fetch(card.supportedInterfaces[0].url, {
      method: "POST",
      headers: { "a2a-version": "1.0", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "Is 4411 paid?" }] } } }),
    });
  assert.equal((await task({})).status, 401);
  assert.match(await (await task({ authorization: "Bearer secret" })).text(), /It is paid\./);
});
