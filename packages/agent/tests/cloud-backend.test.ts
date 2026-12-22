import test from "node:test";
import assert from "node:assert/strict";
import { HttpAgent } from "@ag-ui/client";
import { createAgentServer, createCloudBackend, createThreadRuntime, type SessionEvent, type ThreadRun } from "../src/index.ts";
import { agUi } from "../src/protocols/index.ts";

type Say = { readonly [K in SessionEvent["type"]]: readonly [K, Extract<SessionEvent, { type: K }>["data"]] }[SessionEvent["type"]];
interface Post { readonly path: string; readonly body: Record<string, any> }

/** Cloud's sessions API as the backend sees it: one deployment, whose session says what `script` answers each post with. */
function fakeCloud(script: (post: Post, n: number) => ReadonlyArray<Say>) {
  const posts: Post[] = [];
  const events: Array<{ seq: number; type: string; data: unknown }> = [];
  const readers = new Set<() => void>();
  const say = (said: ReadonlyArray<Say>) => {
    for (const [type, data] of said) events.push({ seq: events.length + 1, type, data });
    for (const wake of readers) wake();
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/api/v1/code/sessions/ses_1/events/stream") {
      let sent = Number(url.searchParams.get("after") ?? 0);
      const encoder = new TextEncoder();
      let push = () => {};
      return new Response(
        new ReadableStream({
          start(controller) {
            push = () => {
              for (; sent < events.length; sent++) {
                const { seq, type, data } = events[sent]!;
                controller.enqueue(encoder.encode(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
              }
            };
            readers.add(push);
            push();
          },
          cancel: () => void readers.delete(push),
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    const post = { path: url.pathname, body: JSON.parse(String(init?.body)) };
    posts.push(post);
    const mail = `in_${posts.length}`;
    queueMicrotask(() => {
      if (post.body.type === "user.message") say([["user.message", { text: post.body.text, origin: "user", input_id: mail }]]);
      say(script(post, posts.length));
    });
    return Response.json(post.path.endsWith("/deployments/billing/sessions") ? { id: "ses_1", status: "starting" } : { id: mail }, { status: 201 });
  };
  return { fetch, posts };
}

const running: Say = ["session.status", { status: "running", stop_reason: null }];
const idle: Say = ["session.status", { status: "idle", stop_reason: "end_turn" }];

const outcomeOf = async (run: ThreadRun) => {
  for await (const _ of run.events);
  return run.outcome;
};

const refundDesk = () =>
  fakeCloud((post) =>
    post.body.type === "user.approval"
      ? [["agent.message", { text: post.body.decision === "allow" ? "Refunded." : "Left as it was." }], idle]
      : post.body.type === "user.message"
        ? [["agent.message", { text: `Heard: ${post.body.text}` }], idle]
        : [
            running,
            ["agent.tool_use", { id: "c1", name: "issue_refund", input: { id: "4411" } }],
            ["requires_action", { ask_id: "cloud_ask", kind: "approval", name: "issue_refund", question: "Refund 4411?", input: { id: "4411" }, tool_use_id: "c1" }],
          ],
  );

test("an AG-UI client talks to a Cloud deployment, and its approval reaches the session", async (t) => {
  const cloud = refundDesk();
  const runtime = createThreadRuntime({ backend: createCloudBackend({ apiKey: "cave_live_test", cloudUrl: "https://api.example.test", deployment: "billing", fetch: cloud.fetch }) });
  t.after(() => runtime.close());
  const server = createAgentServer({ runtime, protocols: [agUi()] });
  const agent = new HttpAgent({ url: "http://agent.test/ag-ui", threadId: "t1", fetch: (url, init) => server.fetch(new Request(url, init)) });

  agent.addMessage({ id: "m1", role: "user", content: "Refund 4411" });
  let interrupts: ReadonlyArray<{ id: string }> = [];
  await agent.runAgent({}, { onRunFinishedEvent: ({ event }) => void (interrupts = (event.outcome as any)?.interrupts ?? []) });
  assert.equal(cloud.posts[0]!.path, "/api/v1/code/deployments/billing/sessions");
  assert.equal(cloud.posts[0]!.body.task, "Refund 4411");
  assert.equal(interrupts.length, 1);

  await agent.runAgent({ resume: [{ interruptId: interrupts[0]!.id, status: "resolved", payload: { approved: true } }] });
  assert.deepEqual([cloud.posts[1]!.body.type, cloud.posts[1]!.body.ask_id, cloud.posts[1]!.body.decision], ["user.approval", "cloud_ask", "allow"]);
  assert.match(JSON.stringify(agent.messages.at(-1)), /Refunded\./);
});

test("an edited conversation goes on in the same Cloud session, which is told what stands", async (t) => {
  const cloud = fakeCloud((post) => [running, ["agent.message", { text: `Heard: ${post.body.task ?? post.body.text}` }], idle]);
  const runtime = createThreadRuntime({ backend: createCloudBackend({ apiKey: "cave_live_test", cloudUrl: "https://api.example.test", deployment: "billing", fetch: cloud.fetch }) });
  t.after(() => runtime.close());

  await outcomeOf(await runtime.run("t1", { text: "Look up 4411", history: [] }));
  const same = await outcomeOf(await runtime.run("t1", { text: "And 4412?", history: [{ role: "user", text: "Look up 4411" }, { role: "assistant", text: "Heard." }] }));
  assert.equal(same.text, "Heard: And 4412?", "an unchanged conversation is only the new message");

  await outcomeOf(await runtime.run("t1", { text: "And 4412?", history: [{ role: "user", text: "Look up 9000" }, { role: "assistant", text: "It is paid." }] }));
  assert.match(cloud.posts[2]!.body.text, /were edited[^]*User: Look up 9000[^]*Assistant: It is paid\.[^]*And 4412\?/);

  await outcomeOf(await runtime.run("t1", { text: "Hello", history: [] }));
  assert.match(cloud.posts[3]!.body.text, /were withdrawn[^]*Hello$/);
  assert.equal(cloud.posts.filter((post) => post.path.endsWith("/deployments/billing/sessions")).length, 1, "one session throughout");
});

test("a deployment brings its own agent and model", () => {
  assert.throws(() => createCloudBackend({ apiKey: "k", deployment: "billing", model: "fast" }), { code: "usage" });
  assert.throws(() => createCloudBackend({ apiKey: "k", deployment: "billing", agent: "triage" }), { code: "usage" });
});

test("what the application says beside a message reaches the Cloud session with it", async (t) => {
  const cloud = fakeCloud((post) => [running, ["agent.message", { text: "Heard." }], idle]);
  const runtime = createThreadRuntime({ backend: createCloudBackend({ apiKey: "cave_live_test", cloudUrl: "https://api.example.test", deployment: "billing", fetch: cloud.fetch }) });
  t.after(() => runtime.close());
  await outcomeOf(await runtime.run("t1", { text: "Is it paid?", developerContext: "The page shows invoice 4411." }));
  await outcomeOf(await runtime.run("t1", { text: "And now?", developerContext: "The page shows invoice 4412." }));
  assert.match(cloud.posts[0]!.body.task, /invoice 4411[^]*Is it paid\?$/);
  assert.match(cloud.posts[1]!.body.text, /invoice 4412[^]*And now\?$/);
});
