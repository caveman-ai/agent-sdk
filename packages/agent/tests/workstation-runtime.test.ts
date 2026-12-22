import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentServer,
  createThreadRuntime,
  JsonlThreadStore,
  LiveEventCoalescer,
  MemoryThreadStore,
  type LiveSessionEvent,
  type ThreadBackend,
} from "../dist/index.js";

function makeMockBackend(): ThreadBackend {
  return {
    name: "mock-backend",
    capabilities: {
      streaming_deltas: true,
      streaming_tool_output: true,
      plan_mode: true,
      structured_plans: true,
      structured_questions: true,
      subagents: true,
      steering: true,
      checkpoints: false,
      cloud_hosted: false,
    },
    models: [
      {
        id: "anthropic/claude-sonnet-4-6",
        provider: "anthropic",
        label: "Claude Sonnet 4.6",
        tier: "balanced",
        context_window: 200_000,
      },
    ],
    async runTurn(ctx) {
      if (ctx.text.includes("ask-question")) {
        const res = await ctx.requestQuestion({
          question: "Pick a target",
          options: ["alpha", "beta"],
          questions: [
            {
              id: "target",
              header: "Target",
              question: "Pick a target",
              options: [
                { label: "alpha", description: "Fast path", recommended: true },
                { label: "beta", description: "Safe path" },
              ],
            },
          ],
        });
        const reply = `Answered: ${res.text}`;
        await ctx.emitDurable("agent.message", { text: reply, turn_id: ctx.turnId });
        return { stopReason: "end_turn", text: reply };
      }

      if (ctx.text.includes("spawn-child")) {
        const child = await ctx.spawnSubagent({ title: "Researcher", task: "hello child" });
        const reply = `Child said: ${child.output}`;
        await ctx.emitDurable("agent.message", { text: reply, turn_id: ctx.turnId });
        return { stopReason: "end_turn", text: reply };
      }

      if (ctx.text.includes("slow-turn")) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 500);
          ctx.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          }, { once: true });
        });
      }

      ctx.emitDelta("agent.message.delta", { delta: "Hello ", turn_id: ctx.turnId });
      ctx.emitDelta("agent.message.delta", { delta: "world", turn_id: ctx.turnId });
      await ctx.emitDurable("plan.updated", {
        steps: [
          { step: "Inspect", status: "completed" },
          { step: "Ship", status: "in_progress" },
        ],
        turn_id: ctx.turnId,
      });
      await ctx.emitDurable("agent.message", { text: `Echo: ${ctx.text}`, turn_id: ctx.turnId });
      return {
        stopReason: "end_turn",
        text: `Echo: ${ctx.text}`,
        usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cost_usd: 0.001 },
      };
    },
  };
}

test("LiveEventCoalescer merges consecutive deltas and flushes before durable events", () => {
  const emitted: LiveSessionEvent[] = [];
  const coalescer = new LiveEventCoalescer({
    windowMs: 50,
    onEmit: (ev) => emitted.push(ev),
  });

  coalescer.push({ seq: -1, type: "agent.message.delta", created_at: "t1", data: { delta: "a" } });
  coalescer.push({ seq: -2, type: "agent.message.delta", created_at: "t2", data: { delta: "b" } });
  coalescer.push({ seq: -3, type: "agent.message.delta", created_at: "t3", data: { delta: "c" } });
  // Durable event forces immediate flush of the single coalesced delta first.
  coalescer.push({ seq: 1, type: "agent.message", created_at: "t4", data: { text: "abc" } });
  coalescer.dispose();

  assert.equal(emitted.length, 2);
  assert.equal(emitted[0]!.type, "agent.message.delta");
  assert.equal((emitted[0] as any).data.delta, "abc");
  assert.equal(emitted[1]!.type, "agent.message");
});

test("ThreadRuntime stops delivery when a listener unsubscribes during a delta flush", async () => {
  const runtime = createThreadRuntime({ backend: makeMockBackend(), coalesceMs: 60_000 });
  try {
    const thread = await runtime.createThread({});
    const first: string[] = [];
    const second: string[] = [];
    const unsubscribe = runtime.subscribe(thread.id, (event) => {
      first.push(event.type);
      if (event.type === "agent.message.delta") unsubscribe();
    });
    runtime.subscribe(thread.id, (event) => second.push(event.type));

    await runtime.sendAndWait(thread.id, "hello");
    assert.equal(first.at(-1), "agent.message.delta");
    assert.ok(second.includes("plan.updated"));
    assert.ok(second.includes("agent.message"));
  } finally {
    await runtime.close();
  }
});

test("LiveEventCoalescer stops buffering when a key change flush disposes it", () => {
  const seen: number[] = [];
  const coalescer = new LiveEventCoalescer({
    windowMs: 60_000,
    onEmit(event) {
      seen.push(event.seq);
      coalescer.dispose();
    },
  });
  coalescer.push({ seq: -1, type: "agent.message.delta", created_at: "t1", data: { delta: "a" } });
  coalescer.push({ seq: -2, type: "agent.thinking.delta", created_at: "t2", data: { delta: "b" } });
  coalescer.flush();
  assert.deepEqual(seen, [-1]);
});

test("LiveEventCoalescer delivers its final batch once and ignores pushes from that callback", () => {
  const seen: number[] = [];
  const coalescer = new LiveEventCoalescer({
    windowMs: 60_000,
    onEmit(event) {
      seen.push(event.seq);
      if (event.seq === -1) {
        coalescer.push({ seq: -2, type: "agent.message.delta", created_at: "t2", data: { delta: "b" } });
      }
    },
  });
  coalescer.push({ seq: -1, type: "agent.message.delta", created_at: "t1", data: { delta: "a" } });
  coalescer.dispose();
  coalescer.dispose();
  coalescer.flush();
  assert.deepEqual(seen, [-1]);
});

test("JsonlThreadStore persists threads, serves windowed snapshots & history pages, forks, and rejects traversal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "caveman-store-test-"));
  try {
    const store = new JsonlThreadStore({ dir, maxCachedThreads: 4 });
    await assert.rejects(() => store.createThread({ id: "../escape" }), /Invalid threadId/);

    const t = await store.createThread({ id: "thr_alpha", title: "Alpha" });
    for (let i = 1; i <= 10; i++) {
      await store.appendEvent(t.id, {
        seq: i,
        type: "agent.message",
        created_at: new Date().toISOString(),
        data: { text: `msg-${i}` },
      });
    }

    // Ephemeral deltas must never be persisted into the durable journal.
    await store.appendEvent(t.id, {
      seq: -99,
      type: "agent.message.delta",
      created_at: new Date().toISOString(),
      data: { delta: "ignored" },
    } as any);

    const snap = await store.getSnapshotWindow(t.id, { tail: 4 });
    assert.ok(snap);
    assert.equal(snap.totalEvents, 10);
    assert.equal(snap.events.length, 4);
    assert.equal(snap.hasMoreBefore, true);
    assert.equal(snap.oldestSeq, 7);
    assert.equal(snap.newestSeq, 10);

    const page = await store.getHistoryPage(t.id, { beforeSeq: 7, limit: 3 });
    assert.equal(page.events.length, 3);
    assert.equal(page.oldestSeq, 4);
    assert.equal(page.hasMoreBefore, true);

    const forked = await store.forkThread(t.id, { upToSeq: 5, title: "Alpha Fork" });
    const forkedSnap = await store.getSnapshotWindow(forked.id, { tail: 20 });
    assert.ok(forkedSnap);
    assert.equal(forkedSnap.events.length, 6); // 5 copied + 1 thread.forked
    assert.equal(forkedSnap.events[5]!.type, "thread.forked");

    // Fresh store instance reads cleanly back from disk
    const reloaded = new JsonlThreadStore({ dir });
    const reloadedSnap = await reloaded.getSnapshotWindow(t.id, { tail: 2 });
    assert.equal(reloadedSnap?.totalEvents, 10);
    assert.equal(reloadedSnap?.newestSeq, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ThreadRuntime handles coalesced streaming, interactive questions, subagents, queueing, and interrupt", async () => {
  const runtime = createThreadRuntime({
    backend: makeMockBackend(),
    store: new MemoryThreadStore(),
    coalesceMs: 25,
  });

  const thread = await runtime.createThread({ title: "Workstation test" });
  const received: LiveSessionEvent[] = [];
  const unsub = runtime.subscribe(thread.id, (ev) => received.push(ev), { coalesceMs: 25 });

  // 1. Standard turn with coalesced deltas + durable plan & message
  const out = await runtime.sendAndWait(thread.id, "build feature");
  assert.equal(out.stopReason, "end_turn");
  assert.equal(out.text, "Echo: build feature");
  assert.ok(received.some((e) => e.type === "agent.message.delta" && (e as any).data.delta === "Hello world"));
  assert.ok(received.some((e) => e.type === "plan.updated"));

  // Durable store must NOT contain ephemeral delta frames
  const snap = await runtime.getSnapshotWindow(thread.id, { tail: 100 });
  assert.ok(snap);
  assert.equal(snap.events.some((e) => e.type.endsWith(".delta")), false);

  // 2. Interactive question ask -> answerQuestion unblocks turn
  const questionPromise = runtime.sendAndWait(thread.id, "ask-question");
  let askId: string | undefined;
  for (let i = 0; i < 40 && !askId; i++) {
    const req = received.find((e) => e.type === "requires_action" && (e as any).data.kind === "question");
    if (req) askId = (req as any).data.ask_id;
    else await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(askId, "expected interactive question ask");
  assert.equal(runtime.answerQuestion(thread.id, askId!, { text: "alpha", answers: { target: "alpha" } }), true);
  const qOut = await questionPromise;
  assert.equal(qOut.text, "Answered: alpha");

  // 3. Subagent delegation spawns child thread and reports lifecycle events
  const subOut = await runtime.sendAndWait(thread.id, "spawn-child");
  assert.equal(subOut.text, "Child said: Echo: hello child");
  assert.ok(received.some((e) => e.type === "agent.subagent" && (e as any).data.status === "completed"));

  // 4. Cooperative interrupt transitions running turn cleanly to interrupted
  const slowPromise = runtime.sendAndWait(thread.id, "slow-turn");
  await new Promise((r) => setTimeout(r, 30));
  await runtime.interrupt(thread.id);
  const slowOut = await slowPromise;
  assert.equal(slowOut.stopReason, "interrupted");

  unsub();
  await runtime.close();
});

test("createAgentServer enforces bearer auth and serves capabilities, snapshots, messages, actions, and SSE", async () => {
  const runtime = createThreadRuntime({ backend: makeMockBackend(), coalesceMs: 10 });
  const server = createAgentServer({ runtime, basePath: "/api/agent", authToken: "secret-token-123" });

  // Fail-closed without bearer token
  const unauth = await server.fetch(new Request("http://localhost/api/agent/capabilities"));
  assert.equal(unauth.status, 401);

  const authHeaders = { authorization: "Bearer secret-token-123", "content-type": "application/json" };

  const capsRes = await server.fetch(new Request("http://localhost/api/agent/capabilities", { headers: authHeaders }));
  assert.equal(capsRes.status, 200);
  const caps = await capsRes.json();
  assert.equal(caps.backend, "mock-backend");
  assert.equal(caps.capabilities.streaming_tool_output, true);

  const createRes = await server.fetch(
    new Request("http://localhost/api/agent/threads", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "API Thread" }),
    }),
  );
  assert.equal(createRes.status, 201);
  const { thread } = await createRes.json();

  const msgRes = await server.fetch(
    new Request(`http://localhost/api/agent/threads/${thread.id}/messages`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "hello via http" }),
    }),
  );
  assert.equal(msgRes.status, 202);

  // Wait briefly for turn to finish
  await new Promise((r) => setTimeout(r, 60));

  const snapRes = await server.fetch(
    new Request(`http://localhost/api/agent/threads/${thread.id}/snapshot?tail=50`, { headers: authHeaders }),
  );
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json();
  assert.ok(snap.events.some((e: any) => e.type === "agent.message" && e.data.text === "Echo: hello via http"));

  // SSE replay from Last-Event-ID: 0
  const abort = new AbortController();
  const sseRes = await server.fetch(
    new Request(`http://localhost/api/agent/threads/${thread.id}/events`, {
      headers: { ...authHeaders, "last-event-id": "0" },
      signal: abort.signal,
    }),
  );
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const firstChunk = await reader.read();
  const decoded = new TextDecoder().decode(firstChunk.value);
  assert.match(decoded, /data: \{/);
  abort.abort();
  await reader.cancel().catch(() => undefined);

  // Empty authToken fails closed at server creation
  assert.throws(() => createAgentServer({ runtime, authToken: "" }), /non-empty/);

  await runtime.close();
});

test("regression: reopened thread subscribe->send preserves seq, truncated jsonl repairs cleanly, and active deleteThread settles cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "caveman-reg-test-"));
  try {
    // 1. Seed store with 3 events + a simulated crash-truncated trailing line
    const store1 = new JsonlThreadStore({ dir });
    const t = await store1.createThread({ id: "thr_reopen", title: "Reopen" });
    for (let i = 1; i <= 3; i++) {
      await store1.appendEvent(t.id, {
        seq: i,
        type: "agent.message",
        created_at: new Date().toISOString(),
        data: { text: `old-${i}` },
      });
    }
    appendFileSync(join(dir, t.id, "events.jsonl"), '{"seq":4,"type":"broken');

    // 2. Fresh runtime after restart: subscribe BEFORE send must still load seq=3 and repair the journal
    const store2 = new JsonlThreadStore({ dir });
    let closedCount = 0;
    let abortedCount = 0;
    const base = makeMockBackend();
    const runtime = createThreadRuntime({
      store: store2,
      backend: {
        ...base,
        async abortThread() {
          abortedCount += 1;
        },
        async closeThread() {
          closedCount += 1;
        },
      },
    });
    const unsub = runtime.subscribe(t.id, () => undefined);
    await runtime.sendAndWait(t.id, "after restart");
    unsub();

    // Reload from disk with a brand new store to prove new events survived past the repaired crash boundary
    const store3 = new JsonlThreadStore({ dir });
    const snap = await store3.getSnapshotWindow(t.id, { tail: 50 });
    assert.ok(snap);
    assert.ok(snap.newestSeq! > 3, "new events must advance beyond seq=3");
    assert.ok(snap.events.some((e) => e.type === "agent.message" && (e.data as any).text === "Echo: after restart"));

    // 3. forceStop calls abortThread (preserving workspace) and NOT closeThread
    await runtime.forceStop(t.id);
    assert.equal(abortedCount, 1);
    assert.equal(closedCount, 0);

    // 4. Deleting an active thread mid-turn settles cleanly with zero unhandled rejections
    const slow = runtime.sendAndWait(t.id, "slow-turn").catch(() => ({ stopReason: "interrupted" as const }));
    await new Promise((r) => setTimeout(r, 20));
    await runtime.deleteThread(t.id);
    await slow;
    assert.equal(closedCount, 1);
    await runtime.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
