import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentServer, createThreadRuntime, JsonlThreadStore, type ThreadRun, type ThreadStore } from "../src/index.ts";
import type { LiveSessionEvent } from "../src/types.ts";
import { billing, lookupInvoice, refundTool, scriptedBackend, until, type ScriptedMessage } from "./support/scripted-agent.ts";

const collect = async (run: ThreadRun) => {
  const events: LiveSessionEvent[] = [];
  for await (const event of run.events) events.push(event);
  return { events, types: events.map((event) => event.type), outcome: await run.outcome };
};

const runtimeOf = (script: ReadonlyArray<ScriptedMessage>, agent = billing(), store?: ThreadStore) => {
  const { backend, seen } = scriptedBackend(script, agent);
  return { runtime: createThreadRuntime({ backend, coalesceMs: 0, ...(store === undefined ? {} : { store }) }), seen };
};

const chooser = { name: "pick_color", description: "Ask the page for a color", input_schema: { type: "object", properties: {} } };

test("a run follows one turn from its message to its end", async () => {
  const { runtime } = runtimeOf([{ text: "Let me look.", calls: [{ id: "c1", name: "lookup_invoice", input: { id: "4411" } }] }, { text: "It is paid." }]);
  const { types, outcome } = await collect(await runtime.run("t1", { text: "Is 4411 paid?" }));
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.text, "It is paid.");
  assert.deepEqual(outcome.usage, { input_tokens: 200, output_tokens: 40, cache_read_tokens: 80, cache_write_tokens: 20, cost_usd: outcome.usage!.cost_usd });
  assert.equal(types.at(-1), "session.status");
  assert.ok(types.indexOf("agent.message") < types.indexOf("agent.tool_use"));
  assert.ok(types.indexOf("agent.tool_use") < types.indexOf("agent.tool_result"));
});

test("a gated call parks the turn, and the next run's approval lets that same call happen", async () => {
  const refund = refundTool();
  const { runtime } = runtimeOf([{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "Refunded." }], billing([refund.tool]));
  const first = await collect(await runtime.run("t1", { text: "Refund 4411" }));
  assert.equal(first.outcome.status, "requires_action");
  assert.deepEqual(refund.refunded, [], "nothing runs before the answer");
  const [ask] = first.outcome.asks;
  assert.equal(ask!.kind, "approval");
  assert.equal(ask!.tool_use_id, "c1");

  const second = await collect(await runtime.run("t1", { replies: [{ type: "user.approval", ask_id: ask!.ask_id, decision: "allow" }] }));
  assert.equal(second.outcome.status, "completed");
  assert.equal(second.outcome.text, "Refunded.");
  assert.deepEqual(refund.refunded, ["4411"]);
  const seqs = [...first.events, ...second.events].filter((event) => event.seq > 0).map((event) => event.seq);
  assert.deepEqual(seqs, [...new Set(seqs)].sort((a, b) => a - b), "the two runs say every event once, in order");
});

test("a refused call does not happen, and the agent reads why", async () => {
  const refund = refundTool();
  const { runtime, seen } = runtimeOf([{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "I did not." }], billing([refund.tool]));
  const { outcome } = await collect(await runtime.run("t1", { text: "Refund 4411" }));
  await collect(await runtime.run("t1", { replies: [{ type: "user.approval", ask_id: outcome.asks[0]!.ask_id, decision: "deny", message: "Too large." }] }));
  assert.deepEqual(refund.refunded, []);
  assert.match(seen[1]!.results[0]!.text, /Too large\./);
});

const twoPicks: ReadonlyArray<ScriptedMessage> = [
  { calls: [{ id: "c1", name: "pick_color", input: {} }, { id: "c2", name: "pick_color", input: {} }] },
  { text: "Red and blue." },
];

test("caller tools that run in parallel park once, together", async () => {
  const { backend, seen } = scriptedBackend(twoPicks, billing(), { loadout: "claude" });
  const runtime = createThreadRuntime({ backend, coalesceMs: 0 });
  const first = await collect(await runtime.run("t1", { text: "Pick two", clientTools: [chooser] }));
  assert.deepEqual(first.outcome.asks.map((ask) => ask.tool_use_id), ["c1", "c2"]);
  assert.ok(seen[0]!.tools.includes("pick_color"));

  const replies = first.outcome.asks.map((ask, i) => ({ type: "user.tool_result" as const, ask_id: ask.ask_id, content: ["red", "blue"][i]!, is_error: false }));
  await assert.rejects(runtime.run("t1", { replies: replies.slice(0, 1) }), { code: "asks_open" });
  const second = await collect(await runtime.run("t1", { replies }));
  assert.equal(second.outcome.status, "completed");
  assert.deepEqual(seen[1]!.results.map((result) => result.text), ["red", "blue"]);
});

test("caller tools that run one at a time park one at a time", async () => {
  const { runtime, seen } = runtimeOf(twoPicks);
  const answer = (ask_id: string, content: string) => ({ replies: [{ type: "user.tool_result" as const, ask_id, content, is_error: false }] });
  const first = await collect(await runtime.run("t1", { text: "Pick two", clientTools: [chooser] }));
  assert.deepEqual(first.outcome.asks.map((ask) => ask.tool_use_id), ["c1"]);
  const second = await collect(await runtime.run("t1", answer(first.outcome.asks[0]!.ask_id, "red")));
  assert.deepEqual(second.outcome.asks.map((ask) => ask.tool_use_id), ["c2"]);
  const third = await collect(await runtime.run("t1", answer(second.outcome.asks[0]!.ask_id, "blue")));
  assert.equal(third.outcome.text, "Red and blue.");
  assert.deepEqual(seen[1]!.results.map((result) => result.text), ["red", "blue"]);
});

test("a message sent with the answers reaches the turn they resume", async () => {
  const { runtime, seen } = runtimeOf([{ calls: [{ id: "c1", name: "pick_color", input: {} }] }, { text: "Blue it is." }]);
  const first = await collect(await runtime.run("t1", { text: "Pick", clientTools: [chooser] }));
  const reply = { type: "user.tool_result" as const, ask_id: first.outcome.asks[0]!.ask_id, content: "red", is_error: false };
  const second = await collect(await runtime.run("t1", { text: "Actually, blue", replies: [reply] }));
  assert.equal(second.outcome.status, "completed");
  assert.equal(seen.length, 2, "one turn, not two");
  assert.ok(seen[1]!.users.some((text) => text.includes("Actually, blue")));
});

test("runs refuse what they cannot mean", async () => {
  const { runtime } = runtimeOf([{ calls: [{ id: "c1", name: "pick_color", input: {} }] }]);
  await assert.rejects(runtime.run("t1", {}), { code: "input_invalid" });
  await assert.rejects(runtime.run("t1", { replies: [{ type: "user.answer", ask_id: "ask_gone", text: "" }] }), { code: "ask_not_open" });
  await assert.rejects(runtime.run("t2", { text: "Pick", clientTools: [chooser, chooser] }), { code: "input_invalid" });
  const { outcome } = await collect(await runtime.run("t1", { text: "Pick", clientTools: [chooser] }));
  const ask_id = outcome.asks[0]!.ask_id;
  await assert.rejects(runtime.run("t1", { text: "And?" }), { code: "asks_open" });
  await assert.rejects(runtime.run("t1", { replies: [{ type: "user.approval", ask_id, decision: "allow" }] }), { code: "input_invalid" });
  await runtime.close();
});

test("a caller tool cannot take the name of one of the agent's own", async () => {
  const { runtime } = runtimeOf([{ text: "Hi." }]);
  const { outcome } = await collect(await runtime.run("t1", { text: "Hi", clientTools: [{ ...chooser, name: lookupInvoice.name }] }));
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "input_invalid");
});

test("an approval no one answers in time is refused, and the next run says so", async () => {
  const refund = refundTool();
  const agent = { ...billing([refund.tool]), gate: { timeoutMs: 40 } };
  const { runtime } = runtimeOf([{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "No one approved it." }], agent);
  const { outcome } = await collect(await runtime.run("t1", { text: "Refund 4411" }));
  await until("the approval expires", () => runtime.getOpenAsks("t1").length === 0);
  const late = await collect(await runtime.run("t1", { replies: [{ type: "user.approval", ask_id: outcome.asks[0]!.ask_id, decision: "allow" }] }));
  assert.equal(late.outcome.text, "No one approved it.");
  assert.deepEqual(refund.refunded, []);
});

test("history the thread does not know replaces what it knew", async () => {
  const { runtime, seen } = runtimeOf([{ text: "One." }, { text: "Two." }, { text: "Two again." }]);
  const prior = [{ role: "user" as const, text: "Earlier" }, { role: "assistant" as const, text: "Yes?" }];
  await collect(await runtime.run("t1", { text: "First", history: prior }));
  assert.deepEqual(seen[0]!.users.map((text) => text.trim()), ["Earlier", "First"]);

  const same = [...prior, { role: "user" as const, text: "First" }, { role: "assistant" as const, text: "One." }];
  const second = await collect(await runtime.run("t1", { text: "Second", history: same }));
  assert.ok(!second.types.includes("thread.history_replaced"), "the same conversation is left alone");

  await collect(await runtime.run("t1", { text: "Second, edited", history: same }));
  assert.deepEqual(seen[2]!.users.map((text) => text.trim()), ["Earlier", "First", "Second, edited"]);
});

test("aborting a run interrupts its turn, and the thread takes the next message at once", async () => {
  const { runtime } = runtimeOf([{ calls: [{ id: "c1", name: "slow", input: { id: "1" } }] }, { text: "Fresh." }], {
    ...billing([]),
    tools: [{ ...lookupInvoice, name: "slow", call: () => new Promise((resolve) => setTimeout(() => resolve({ content: "late", isError: false }), 150)) }],
  });
  const controller = new AbortController();
  const run = await runtime.run("t1", { text: "Go", signal: controller.signal });
  setTimeout(() => controller.abort(), 30);
  assert.equal((await collect(run)).outcome.status, "interrupted");
  assert.equal((await collect(await runtime.run("t1", { text: "Again" }))).outcome.status, "completed");
});

test("a subagent's approval asks the thread that spawned it", async () => {
  const refund = refundTool();
  const { runtime } = runtimeOf(
    [
      { calls: [{ id: "p1", name: "delegate_subagent", input: { title: "Refunder", prompt: "Refund 4411" } }] },
      { calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] },
      { text: "Child done." },
      { text: "All done." },
    ],
    billing([refund.tool]),
  );
  const first = await collect(await runtime.run("t1", { text: "Have it refunded" }));
  assert.equal(first.outcome.status, "requires_action", JSON.stringify(first.outcome));
  assert.equal(first.outcome.asks[0]!.tool_use_id, undefined, "the call is not one this thread showed");
  const second = await collect(await runtime.run("t1", { replies: [{ type: "user.approval", ask_id: first.outcome.asks[0]!.ask_id, decision: "allow" }] }));
  assert.equal(second.outcome.text, "All done.");
  assert.deepEqual(refund.refunded, ["4411"]);
});

test("a subagent stopped on its own takes back what it asked", async () => {
  const refund = refundTool();
  const { runtime } = runtimeOf(
    [
      { calls: [{ id: "p1", name: "delegate_subagent", input: { title: "Refunder", prompt: "Refund 4411" } }] },
      { calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] },
      { text: "It was stopped." },
      { text: "It was stopped." },
    ],
    billing([refund.tool]),
  );
  const { outcome } = await collect(await runtime.run("t1", { text: "Have it refunded" }));
  const child = (await runtime.listThreads()).find((thread) => thread.parentThreadId === "t1")!;
  await runtime.interrupt(child.id);
  await until("the ask closes", () => runtime.getOpenAsks("t1").length === 0);
  const next = await collect(await runtime.run("t1", { replies: [{ type: "user.approval", ask_id: outcome.asks[0]!.ask_id, decision: "allow" }] }));
  assert.equal(next.outcome.status, "completed", "the parent's turn goes on");
  assert.deepEqual(refund.refunded, [], "an answer that comes too late runs nothing");
});

test("events keep their order when the store is slower than the stream", async () => {
  const dir = mkdtempSync(join(tmpdir(), "caveman-run-test-"));
  try {
    const { runtime } = runtimeOf(
      [{ text: "Looking now.", calls: [{ id: "c1", name: "lookup_invoice", input: { id: "1" } }] }, { text: "Paid in full." }],
      billing(),
      new JsonlThreadStore({ dir }),
    );
    const { events } = await collect(await runtime.run("t1", { text: "Is 1 paid?" }));
    const result = events.findIndex((event) => event.type === "agent.tool_result");
    const answer = events.findIndex((event) => event.type === "agent.message.delta" && event.data.item_id === "m2:c0");
    assert.ok(result !== -1 && answer > result, "no word of the answer before the result it rests on");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("leaving a run early says so to whoever waits on its outcome, and the turn goes on", async () => {
  const { runtime } = runtimeOf([{ text: "Let me look.", calls: [{ id: "c1", name: "lookup_invoice", input: { id: "4411" } }] }, { text: "It is paid." }]);
  const run = await runtime.run("t1", { text: "Is 4411 paid?" });
  for await (const _ of run.events) break;
  await assert.rejects(run.outcome, { code: "run_left" });
  const said = async () => (await runtime.getEventsAfter("t1", 0)).filter((event) => event.type === "agent.message").map((event) => event.data.text);
  while (!(await said()).includes("It is paid.")) await new Promise((resolve) => setTimeout(resolve, 10));
});

test("a question left blank beside answered ones stays blank", async () => {
  const options = [{ label: "a" }, { label: "b" }];
  const questions = [{ id: "region", header: "Region", question: "Which region?", options }, { id: "channel", header: "Channel", question: "Which channel?", options }];
  const { runtime, seen } = runtimeOf([{ calls: [{ id: "c1", name: "ask_user_question", input: { questions } }] }, { text: "Set." }]);
  const { outcome } = await collect(await runtime.run("t1", { text: "Set it up" }));
  await collect(await runtime.run("t1", { replies: [{ type: "user.answer", ask_id: outcome.asks[0]!.ask_id, text: "EU", answers: { region: "EU" } }] }));
  assert.deepEqual(JSON.parse(seen[1]!.results[0]!.text).answers.map((answer: any) => answer.questionId), ["region"]);
});

test("an answer of the wrong shape is refused, and the question stays open", async () => {
  const options = [{ label: "a" }, { label: "b" }];
  const questions = [{ id: "region", header: "Region", question: "Which region?", options }];
  const { runtime, seen } = runtimeOf([{ calls: [{ id: "c1", name: "ask_user_question", input: { questions } }] }, { text: "Set." }]);
  const server = createAgentServer({ runtime });
  const { outcome } = await collect(await runtime.run("t1", { text: "Set it up" }));
  const ask_id = outcome.asks[0]!.ask_id;
  const post = (answers: unknown) => server.fetch(new Request("http://x/threads/t1/actions", { method: "POST", body: JSON.stringify({ action: "answer", askId: ask_id, text: "EU", answers }) }));
  for (const region of [null, 3, { name: "EU" }, ["EU", 3]]) {
    const reply = { type: "user.answer" as const, ask_id, text: "EU", answers: { region } as any };
    await assert.rejects(runtime.run("t1", { replies: [reply] }), { code: "input_invalid" });
    assert.equal(runtime.reply("t1", reply), false);
    assert.equal((await post({ region })).status, 400);
  }
  assert.equal(runtime.getOpenAsks("t1").length, 1);
  assert.equal((await post({ region: ["EU"] })).status, 200);
  await until("the turn goes on", () => seen.length === 2);
  assert.match(seen[1]!.results[0]!.text, /EU/);
});

test("a message queued behind a run has a turn of its own, which is not the run's", async () => {
  const refund = refundTool();
  const { runtime } = runtimeOf([{ calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] }, { text: "Refunded." }, { text: "In May." }], billing([refund.tool]));
  const first = await collect(await runtime.run("t1", { text: "Refund 4411" }));
  await runtime.send("t1", "When was it paid?");
  const second = await collect(await runtime.run("t1", { replies: [{ type: "user.approval", ask_id: first.outcome.asks[0]!.ask_id, decision: "allow" }] }));
  assert.equal(second.outcome.text, "Refunded.");
  assert.equal(second.types.filter((type) => type === "turn.terminal").length, 1);
  while (!(await runtime.getEventsAfter("t1", 0)).some((event) => event.type === "agent.message" && event.data.text === "In May.")) await new Promise((resolve) => setTimeout(resolve, 10));
});

test("a finished subagent's thread, gone on with directly, asks its own caller", async () => {
  const refund = refundTool();
  const { runtime } = runtimeOf(
    [
      { calls: [{ id: "p1", name: "delegate_subagent", input: { title: "Helper", prompt: "Look into 4411" } }] },
      { text: "Looked." },
      { text: "All done." },
      { calls: [{ id: "c1", name: "issue_refund", input: { id: "4411" } }] },
    ],
    billing([refund.tool]),
  );
  assert.equal((await collect(await runtime.run("t1", { text: "Have it looked into" }))).outcome.text, "All done.");
  const child = (await runtime.listThreads()).find((thread) => thread.parentThreadId === "t1")!;
  const { outcome } = await collect(await runtime.run(child.id, { text: "Now refund it" }));
  assert.equal(outcome.status, "requires_action");
  assert.equal(runtime.getOpenAsks("t1").length, 0);
  await runtime.close();
});
