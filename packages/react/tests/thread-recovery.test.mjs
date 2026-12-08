import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { create, act } from "react-test-renderer";
import { useThread } from "../src/workstation.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

async function fixture(t, pendingStream = false) {
  const previous = { fetch: globalThis.fetch, EventSource: globalThis.EventSource, requestAnimationFrame: globalThis.requestAnimationFrame };
  const sources = [], posts = [], frames = [];
  let view, root, snapshots = 0;
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
  globalThis.EventSource = class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url) {
      this.url = url;
      this.readyState = pendingStream === "all" || (sources.length && pendingStream) ? 0 : 1;
      sources.push(this);
      queueMicrotask(() => { if (this.readyState === 1) this.onopen?.(); });
    }
    close() { this.readyState = 2; }
    open() { this.readyState = 1; this.onopen(); }
    fail() { this.readyState = 2; this.onerror(); }
    event(event) { this.onmessage({ data: JSON.stringify(event) }); }
  };
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") { posts.push(url); return Response.json({ inputId: "next" }); }
    if (url.includes("/history?")) return Response.json({
      events: [{ seq: 1, type: "user.message", data: { text: "older loaded", input_id: "old" } }],
      oldestSeq: 1, hasMoreBefore: false,
    });
    snapshots++;
    return Response.json({
      thread: { id: "A" },
      events: [{ seq: 50, type: "user.message", data: { text: "current", input_id: "current" } }],
      oldestSeq: 50, newestSeq: 50, hasMoreBefore: true,
    });
  };
  function App({ threadId = "A" }) { view = useThread({ api: "/api", threadId }); return null; }
  t.after(async () => { if (root) await act(() => root.unmount()); Object.assign(globalThis, previous); });
  await act(async () => { root = create(createElement(App)); });
  return {
    sources, posts, view: () => view, snapshots: () => snapshots,
    flush: () => { for (const frame of frames.splice(0)) frame(); },
    navigate: () => root.update(createElement(App, { threadId: "B" })),
  };
}

test("recovery waits for replacement event stream before sending", async t => {
  const f = await fixture(t, true);
  let result;
  await act(async () => { f.sources[0].fail(); void f.view().send("next").catch(error => { result = error; }); });
  assert.equal(f.sources[1].readyState, 0);
  assert.equal(f.posts.length, 0);
  await act(async () => { f.sources[1].fail(); });
  assert.equal(f.posts.length, 0);
  assert.equal(result?.message, "cave_react_thread_not_ready");
});

test("same-view recovery keeps loaded history and pagination cursor", async t => {
  const f = await fixture(t);
  await act(async () => { await f.view().loadOlder(); });
  assert.equal(f.view().messages.some(x => x.text === "older loaded"), true);
  await act(async () => { f.sources[0].fail(); await f.view().send("next"); });
  assert.equal(f.view().messages.some(x => x.text === "older loaded"), true);
  assert.equal(f.view().oldestSeq, 1);
  assert.equal(f.view().hasMoreBefore, false);
  assert.equal(f.snapshots(), 1);
});

test("recovery retains queued events and resumes after the durable cursor", async t => {
  const f = await fixture(t);
  const queued = { seq: 51, type: "user.message", data: { text: "queued", input_id: "queued" } };
  await act(async () => {
    f.sources[0].event(queued);
    f.sources[0].event({ seq: -1, type: "agent.message.delta", data: { delta: "partial" } });
    f.sources[0].fail();
    await f.view().send("next");
    assert.equal(f.sources[1].url, "/api/threads/A/events?after=51");
    f.sources[1].event(queued);
    f.sources[1].event({ seq: 52, type: "agent.message", data: { text: "complete" } });
    f.sources[0].event({ seq: 999, type: "user.message", data: { text: "retired" } });
    f.flush();
  });
  assert.equal(f.view().messages.filter(x => x.text === "queued").length, 1);
  assert.equal(f.view().messages.some(x => x.text === "complete"), true);
  assert.equal(f.view().messages.some(x => x.text === "retired"), false);
  assert.equal(f.view().newestSeq, 52);
  assert.equal(f.view().error, null);
});

test("concurrent recovery sends wait for one stream and retain distinct messages", async t => {
  const f = await fixture(t, true);
  let first, second;
  await act(async () => {
    f.sources[0].fail();
    first = f.view().send("first");
    second = f.view().send("second");
  });
  assert.equal(f.sources.length, 2);
  assert.equal(f.posts.length, 0);
  await act(async () => { f.sources[1].open(); await Promise.all([first, second]); });
  assert.equal(f.posts.length, 2);
  assert.deepEqual(f.view().messages.filter(x => x.optimistic).map(x => x.text), ["first", "second"]);
});

test("navigation settles sends waiting for a replacement stream", async t => {
  const f = await fixture(t, true);
  let result;
  await act(async () => { f.sources[0].fail(); void f.view().send("next").catch(error => { result = error; }); });
  await act(async () => { f.navigate(); });
  assert.equal(result?.message, "cave_react_thread_view_changed");
  assert.equal(f.sources[1].readyState, 2);
  await act(async () => { f.sources[1].open(); });
  assert.equal(f.posts.length, 0);
  assert.equal(f.view().messages.some(x => x.optimistic), false);
});

test("a stream that never opens times out without sending and permits retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, true);
  let result;
  await act(async () => { f.sources[0].fail(); void f.view().send("next").catch(error => { result = error; }); });
  await act(async () => { t.mock.timers.tick(10_000); });
  assert.equal(result?.message, "cave_react_thread_not_ready");
  assert.equal(f.posts.length, 0);
  assert.equal(f.sources[1].readyState, 2);
  assert.equal(f.view().error.code, "stream_failed");
  let retry;
  await act(async () => { retry = f.view().send("retry"); });
  await act(async () => { f.sources[2].open(); await retry; });
  assert.equal(f.posts.length, 1);
  assert.equal(f.view().error, null);
});

for (const readyState of [0, 2]) {
  test(`loaded history remains available while stream state is ${readyState}`, async t => {
    const f = await fixture(t);
    await act(async () => {
      f.sources[0].readyState = readyState;
      f.sources[0].onerror();
      await f.view().loadOlder();
    });
    assert.equal(f.view().messages.some(message => message.text === "older loaded"), true);
    assert.equal(f.view().oldestSeq, 1);
    assert.equal(f.view().hasMoreBefore, false);
    assert.equal(f.posts.length, 0);
    assert.equal(f.sources.length, 1);
  });
}

test("snapshot history can load before the first stream opens while sends wait", async t => {
  const f = await fixture(t, "all");
  let send;
  await act(async () => {
    await f.view().loadOlder();
    send = f.view().send("next");
  });
  assert.equal(f.view().messages.some(message => message.text === "older loaded"), true);
  assert.equal(f.posts.length, 0);
  await act(async () => { f.sources[0].open(); await send; });
  assert.equal(f.posts.length, 1);
});

test("sending during a transient reconnect waits for its replacement stream", async t => {
  const f = await fixture(t, true);
  let send;
  await act(async () => {
    f.sources[0].readyState = 0;
    f.sources[0].onerror();
    send = f.view().send("next");
  });
  assert.equal(f.sources.length, 2);
  assert.equal(f.sources[0].readyState, 2);
  assert.equal(f.sources[1].url, "/api/threads/A/events?after=50");
  assert.equal(f.posts.length, 0);
  await act(async () => { f.sources[0].open(); });
  assert.equal(f.posts.length, 0);
  await act(async () => { f.sources[1].open(); await send; });
  assert.equal(f.posts.length, 1);
});
