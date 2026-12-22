// The AI SDK against its own chat: `AbstractChat` is what `useChat` wraps, so this is the browser's half as it ships.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  AbstractChat,
  DefaultChatTransport,
  lastAssistantMessageIsCompleteWithApprovalResponses,
  lastAssistantMessageIsCompleteWithToolCalls,
  type ChatState,
  type ChatStatus,
  type UIMessage,
} from "ai";
import { aiSdk, type AiSdkOptions } from "../src/protocols/index.ts";
import { billing, refundTool, scriptedBackend, serve, until, type ScriptedMessage } from "./support/scripted-agent.ts";

class State implements ChatState<UIMessage> {
  status: ChatStatus = "ready";
  error: Error | undefined;
  messages: UIMessage[] = [];
  pushMessage = (message: UIMessage) => void this.messages.push(message);
  popMessage = () => void this.messages.pop();
  replaceMessage = (index: number, message: UIMessage) => void (this.messages[index] = structuredClone(message));
  snapshot = <T>(value: T): T => structuredClone(value);
}

class Chat extends AbstractChat<UIMessage> {
  requests = 0;
  constructor(url: string, id = "chat1") {
    const count = () => void (this.requests += 1);
    super({
      id,
      state: new State(),
      transport: new DefaultChatTransport({ api: `${url}/ai-sdk`, fetch: (...args) => (count(), fetch(...args)) }),
      sendAutomaticallyWhen: ({ messages }) => lastAssistantMessageIsCompleteWithApprovalResponses({ messages }) || lastAssistantMessageIsCompleteWithToolCalls({ messages }),
    });
  }
  get parts(): any[] {
    return this.messages.at(-1)!.parts;
  }
  get text(): string {
    return this.parts.filter((part) => part.type === "text").map((part) => part.text).join(" ");
  }
  settled = (text: string) => until(`the chat says "${text}"`, () => this.status === "ready" && this.text.includes(text));
}

const start = (t: TestContext, script: ReadonlyArray<ScriptedMessage>, agent = billing(), options: AiSdkOptions = {}) => {
  const { backend, seen } = scriptedBackend(script, agent);
  return serve(t, backend, { protocols: [aiSdk(options)] }).then((server) => Object.assign(server, { seen }));
};

const pickColor = { name: "pick_color", description: "Ask the page for a color", input_schema: { type: "object", properties: {} } };

test("streams reasoning, text, tool parts and usage", async (t) => {
  const server = await start(t, [
    { thinking: "Need the invoice.", text: "Let me look.", calls: [{ id: "c1", name: "lookup_invoice", input: { id: "4411" } }] },
    { text: "It is paid." },
  ]);
  const chat = new Chat(server.url);
  await chat.sendMessage({ text: "Is 4411 paid?" });
  assert.equal(chat.error, undefined);
  assert.deepEqual(chat.parts.map((part) => part.type), ["step-start", "reasoning", "text", "tool-lookup_invoice", "step-start", "text"]);
  const call = chat.parts[3];
  assert.equal(call.state, "output-available");
  assert.deepEqual([call.input, call.output], [{ id: "4411" }, { id: "4411", status: "paid" }]);
  assert.equal((chat.messages.at(-1)!.metadata as any).usage.output_tokens, 40);
  assert.equal(chat.requests, 1, "a finished turn is not sent on");
});

test("keeps the conversation, and regenerating starts from before the answer", async (t) => {
  const server = await start(t, [{ text: "One." }, { text: "Two." }, { text: "Two again." }]);
  const chat = new Chat(server.url);
  await chat.sendMessage({ text: "First" });
  await chat.sendMessage({ text: "Second" });
  await chat.regenerate();
  assert.equal(chat.text, "Two again.");
  assert.deepEqual(server.seen.map((request) => request.users.map((text) => text.trim())), [["First"], ["First", "Second"], ["First", "Second"]]);
});

test("an approval continues the same message, and a refusal shows as one", async (t) => {
  for (const approved of [true, false]) {
    const refund = refundTool();
    const server = await start(t, [{ text: "Refunding.", calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "Handled." }], billing([refund.tool]));
    const chat = new Chat(server.url);
    await chat.sendMessage({ text: "Refund 4411" });
    const call = chat.parts.find((part) => part.type === "tool-issue_refund");
    assert.equal(call.state, "approval-requested");
    assert.deepEqual(refund.refunded, []);
    await chat.addToolApprovalResponse({ id: call.approval.id, approved });
    await chat.settled("Handled.");
    assert.equal(chat.error, undefined);
    assert.equal(chat.messages.length, 2, "one question, one answer");
    assert.equal(chat.parts.find((part) => part.type === "tool-issue_refund").state, approved ? "output-available" : "output-denied");
    assert.deepEqual(refund.refunded, approved ? ["4411"] : []);
    assert.equal(chat.requests, 2);
  }
});

test("the browser runs a client tool and the turn goes on", async (t) => {
  const server = await start(t, [{ calls: [{ id: "c1", name: "pick_color", input: {} }] }, { text: "Red it is." }], billing(), { clientTools: [pickColor] });
  const chat = new Chat(server.url);
  await chat.sendMessage({ text: "Paint it" });
  assert.equal(chat.parts.find((part) => part.type === "tool-pick_color").state, "input-available");
  await chat.addToolOutput({ tool: "pick_color" as never, toolCallId: "c1", output: { color: "red" } as never });
  await chat.settled("Red it is.");
  assert.equal(chat.error, undefined);
  assert.deepEqual(server.seen[1]!.results, [{ text: '{"color":"red"}', isError: false }]);
});

test("a question is a call the browser answers", async (t) => {
  const questions = [{ id: "env", header: "Target", question: "Which one?", options: [{ label: "staging" }, { label: "production" }] }];
  const server = await start(t, [{ calls: [{ id: "c1", name: "ask_user_question", input: { questions } }] }, { text: "Staging, then." }]);
  const chat = new Chat(server.url);
  await chat.sendMessage({ text: "Deploy" });
  await chat.addToolOutput({ tool: "ask_user_question" as never, toolCallId: "c1", output: { env: "staging" } as never });
  await chat.settled("Staging, then.");
  assert.match(server.seen[1]!.results[0]!.text, /staging/);
});

test("a new message instead of an answer refuses the call and is heard", async (t) => {
  const refund = refundTool();
  const server = await start(t, [{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "Left it alone." }], billing([refund.tool]));
  const chat = new Chat(server.url);
  await chat.sendMessage({ text: "Refund 4411" });
  await chat.sendMessage({ text: "Never mind" });
  assert.equal(chat.error, undefined);
  assert.equal(chat.text, "Left it alone.");
  assert.deepEqual(refund.refunded, []);
  assert.ok(server.seen[1]!.users.some((text) => text.includes("Never mind")));
  assert.equal(new Set(chat.messages.map((message) => message.id)).size, chat.messages.length, "every message has its own id");
});

test("stopping interrupts the turn, and the chat goes on", async (t) => {
  const slow = { ...billing().tools![0] as object, name: "slow", call: () => new Promise((resolve) => setTimeout(() => resolve({ content: "late", isError: false }), 120)) };
  const server = await start(t, [{ calls: [{ id: "c1", name: "slow", input: { id: "1" } }] }, { text: "Fresh." }], billing([slow as never]));
  const chat = new Chat(server.url);
  const sent = chat.sendMessage({ text: "Go" });
  await until("the call shows", () => chat.messages.length === 2 && chat.parts.some((part) => part.type === "tool-slow"));
  await chat.stop();
  await sent;
  const status = async () => (await server.runtime.getSnapshotWindow("chat1"))!.events.at(-1)!;
  for (let i = 0; (await status()).type !== "session.status" || (await status() as any).data.status !== "idle"; i++) {
    assert.ok(i < 400, "the turn ends");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal((await status() as any).data.stop_reason, "interrupted");
  await chat.sendMessage({ text: "Again" });
  assert.equal(chat.error, undefined);
});
