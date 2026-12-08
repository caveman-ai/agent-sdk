import test from "node:test";
import assert from "node:assert/strict";
import { createServer, get } from "node:http";
import { once } from "node:events";
import { createAgentServer, type ThreadRuntime } from "../dist/index.js";

function fixture() {
  let release!: () => void;
  let fail!: (error: Error) => void;
  const history = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
  let active = 0;
  let unsubscribed = 0;
  const runtime = {
    getThread: async () => ({ id: "stream-test" }),
    subscribe() {
      active++;
      return () => { active--; unsubscribed++; };
    },
    getEventsAfter: async () => { await history; return []; },
  } as unknown as ThreadRuntime;
  const abort = new AbortController();
  const request = new Request("http://localhost/threads/stream-test/events?after=0", { signal: abort.signal });
  return { server: createAgentServer({ runtime, keepaliveMs: 1000 }), request, abort, release, fail,
    active: () => active, unsubscribed: () => unsubscribed };
}

for (const when of ["before subscription", "during replay"] as const) {
  test(`SSE abort ${when} releases subscriptions before replay completes`, async (t) => {
    const f = fixture();
    if (when === "before subscription") f.abort.abort();
    const response = await f.server.fetch(f.request);
    t.after(async () => { f.release(); await response.body?.cancel().catch(() => {}); });
    if (when === "during replay") {
      assert.equal(f.active(), 1);
      f.abort.abort();
    }
    assert.equal(f.active(), 0);
    f.release();
    assert.equal((await response.body!.getReader().read()).done, true);
    assert.equal(f.unsubscribed(), when === "during replay" ? 1 : 0);
  });
}

test("SSE replay failures release the subscriber and error the response body", async (t) => {
  const f = fixture();
  const response = await f.server.fetch(f.request);
  const reader = response.body!.getReader();
  t.after(async () => { f.abort.abort(); await reader.cancel().catch(() => {}); });
  f.fail(new Error("history unavailable"));
  await assert.rejects(reader.read(), /history unavailable/);
  assert.equal(f.active(), 0);
  assert.equal(f.unsubscribed(), 1);
});

test("SSE body cancellation during replay cannot restart its subscription", async () => {
  const f = fixture();
  const response = await f.server.fetch(f.request);
  const cancelled = response.body!.cancel();
  f.release();
  await cancelled;
  f.abort.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.active(), 0);
  assert.equal(f.unsubscribed(), 1);
});


test("Node SSE remains live after receiving GET and unsubscribes on socket close", { timeout: 5000 }, async (t) => {
  const f = fixture();
  f.release();
  const server = createServer(f.server.nodeHandler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as { port: number };
  const request = get(`http://127.0.0.1:${address.port}/threads/stream-test/events?after=0`);
  t.after(() => request.destroy());
  const [response] = await once(request, "response");
  await once(response, "data");
  assert.equal(f.active(), 1);
  request.destroy();
  for (let i = 0; i < 50 && f.active() !== 0; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(f.active(), 0);
  assert.equal(f.unsubscribed(), 1);
});


test("SSE replay still deduplicates durable events without losing buffered live deltas", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const event = (seq: number, type = "agent.message") => ({ seq, type, created_at: "2026-01-01T00:00:00Z", data: {} });
  let emit!: (value: ReturnType<typeof event>) => void;
  let active = 0;
  const runtime = {
    getThread: async () => ({ id: "test" }),
    subscribe(_id: string, listener: typeof emit) { emit = listener; active++; return () => { active--; }; },
    getEventsAfter: async () => { await gate; return [event(1)]; },
  } as unknown as ThreadRuntime;
  const response = await createAgentServer({ runtime }).fetch(new Request("http://localhost/threads/test/events?after=0"));
  const reader = response.body!.getReader();
  try {
    emit(event(1));
    emit(event(2));
    emit(event(0, "agent.message.delta"));
    release();
    const chunks: string[] = [];
    for (let i = 0; i < 3; i++) chunks.push(new TextDecoder().decode((await reader.read()).value));
    assert.deepEqual(chunks.map(chunk => JSON.parse(chunk.split("data: ")[1]!).seq), [1, 2, 0]);
    assert.match(chunks[0]!, /^id: 1\n/);
    assert.match(chunks[1]!, /^id: 2\n/);
    assert.doesNotMatch(chunks[2]!, /^id:/);
  } finally {
    release();
    await reader.cancel();
  }
  assert.equal(active, 0);
});

test("Node SSE opens an idle stream before the client connection deadline", { timeout: 7000 }, async (t) => {
  const runtime = {
    getThread: async () => ({ id: "idle" }),
    subscribe: () => () => {},
    getEventsAfter: async () => [],
  } as unknown as ThreadRuntime;
  // Exercise the default keepalive through the actual Node HTTP adapter.
  const server = createServer(createAgentServer({ runtime }).nodeHandler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as { port: number };
  const request = get(`http://127.0.0.1:${address.port}/threads/idle/events?after=0`);
  t.after(() => request.destroy());
  request.setTimeout(3000, () => request.destroy(new Error("idle_stream_connection_deadline")));
  const [response] = await once(request, "response");
  assert.match(response.headers["content-type"], /^text\/event-stream/);
  const [chunk] = await once(response, "data");
  assert.equal(chunk.toString(), ": connected\n\n");
  request.destroy();
});
