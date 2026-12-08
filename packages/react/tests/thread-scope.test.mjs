import test from "node:test";
import assert from "node:assert/strict";
import { createElement, useEffect, useLayoutEffect, useRef, StrictMode } from "react";
import { create, act } from "react-test-renderer";
import { useThread } from "../src/workstation.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

async function mount(t, onLayout) {
  const pending = [];
  const previousFetch = globalThis.fetch;
  const previousSource = globalThis.EventSource;
  globalThis.EventSource = class { static CLOSED = 2; constructor() { queueMicrotask(() => this.onopen?.()); } close() {} };
  globalThis.fetch = async (input, options) => {
    const url = new URL(input, "http://localhost");
    const id = /\/threads\/([^/]+)/.exec(url.pathname)[1];
    if (url.pathname.endsWith("/snapshot")) return Response.json({
      thread: { id }, newestSeq: 50, oldestSeq: 50, hasMoreBefore: true,
      events: [{ seq: 50, type: "user.message", data: { text: `${id} current`, input_id: `${id}-current` } }],
    });
    const deferred = Promise.withResolvers();
    pending.push({ url, options, ...deferred });
    return deferred.promise;
  };
  let view;
  function App(props) {
    view = useThread(props);
    useLayoutEffect(() => { onLayout?.(view); }, [props.api, props.threadId]);
    return null;
  }
  let root;
  await act(async () => { root = create(createElement(App, { api: "/api", threadId: "A" })); });
  t.after(async () => {
    await act(() => root.unmount());
    globalThis.fetch = previousFetch;
    globalThis.EventSource = previousSource;
  });
  return { view: () => view, pending, switch: (props) => act(() => root.update(createElement(App, { api: "/api", threadId: "A", ...props }))) };
}

const oldPage = () => Response.json({ events: [{ seq: 1, type: "user.message", data: { text: "A private history", input_id: "A-old" } }], oldestSeq: 1, hasMoreBefore: false });

for (const change of ["thread", "api", "round-trip"]) {
  test(`late history cannot enter a different ${change} view`, async (t) => {
    const app = await mount(t);
    let request;
    await act(() => { request = app.view().loadOlder(); });
    await app.switch(change === "api" ? { api: "/other" } : { threadId: "B" });
    if (change === "round-trip") await app.switch({ threadId: "A" });
    await act(async () => { app.pending[0].resolve(oldPage()); await request; });
    assert.equal(app.view().messages.some(m => m.text === "A private history"), false);
    assert.equal(app.view().hasMoreBefore, true);
  });
}

test("late send failure cannot put the next thread into an error state", async (t) => {
  const app = await mount(t);
  let request;
  await act(() => { request = app.view().send("message").catch(error => error); });
  await app.switch({ threadId: "B" });
  await act(async () => { app.pending[0].reject(new Error("offline")); await request; });
  assert.equal(app.view().thread.id, "B");
  assert.equal(app.view().error, null);
  assert.equal(app.view().phase, "idle");
});


test("current-view history still loads and duplicate pagination shares one request", async (t) => {
  const app = await mount(t);
  let request;
  await act(() => { request = app.view().loadOlder(); void app.view().loadOlder(); });
  assert.equal(app.pending.length, 1);
  assert.equal(app.view().loadingOlder, true);
  await act(async () => { app.pending[0].resolve(oldPage()); await request; });
  assert.equal(app.view().messages[0].text, "A private history");
  assert.equal(app.view().hasMoreBefore, false);
  assert.equal(app.view().loadingOlder, false);
});

test("old pagination completion cannot clear the new view's loading flag", async (t) => {
  const app = await mount(t);
  let oldRequest;
  await act(() => { oldRequest = app.view().loadOlder(); });
  await app.switch({ threadId: "B" });
  assert.equal(app.view().loadingOlder, false);
  let newRequest;
  await act(() => { newRequest = app.view().loadOlder(); });
  assert.equal(app.pending.length, 2);
  await act(async () => { app.pending[0].resolve(oldPage()); await oldRequest; });
  assert.equal(app.view().loadingOlder, true);
  await act(async () => { app.pending[1].resolve(Response.json({ events: [], hasMoreBefore: false })); await newRequest; });
  assert.equal(app.view().loadingOlder, false);
  assert.equal(app.view().messages[0].text, "B current");
});

test("current-view send failure still removes its optimistic echo and reports failure", async (t) => {
  const app = await mount(t);
  let request;
  await act(() => { request = app.view().send("new message").catch(error => error); });
  assert.equal(app.view().messages.some(m => m.optimistic), true);
  await act(async () => { app.pending[0].reject(new Error("offline")); await request; });
  assert.equal(app.view().messages.some(m => m.optimistic), false);
  assert.equal(app.view().error.code, "send_failed");
});

for (const [name, effect] of [["layout effect", useLayoutEffect], ["passive effect", useEffect]]) {
  test(`send from child ${name} works on mount and view changes`, async (t) => {
    const previousFetch = globalThis.fetch;
    const previousSource = globalThis.EventSource;
    const posts = [];
    const errors = [];
    globalThis.EventSource = class { static CLOSED = 2; constructor() { queueMicrotask(() => this.onopen?.()); } close() {} };
    globalThis.fetch = async (input, options) => {
      if (options?.method === "POST") posts.push(input);
      return Response.json(options?.method === "POST" ? {} : { thread: {}, events: [] });
    };
    function Child({ send }) {
      const sent = useRef(null);
      effect(() => {
        // The consumer owns one-send intent across development effect replays.
        if (sent.current === send) return;
        sent.current = send;
        void send("hello").catch(error => errors.push(error.message));
      }, [send]);
      return null;
    }
    let view;
    function App(props) { view = useThread(props); return createElement(Child, { send: view.send }); }
    let root;
    const render = props => createElement(StrictMode, null, createElement(App, props));
    t.after(async () => {
      if (root) await act(() => root.unmount());
      globalThis.fetch = previousFetch;
      globalThis.EventSource = previousSource;
    });
    await act(async () => { root = create(render({ api: "/api", threadId: "A" })); });
    assert.deepEqual(errors, []);
    assert.deepEqual(posts, ["/api/threads/A/messages"]);
    assert.equal(view.messages.filter(message => message.optimistic).length, 1);
    await act(() => root.update(render({ api: "/api", threadId: "B" })));
    assert.deepEqual(errors, []);
    assert.deepEqual(posts, ["/api/threads/A/messages", "/api/threads/B/messages"]);
    await act(() => root.update(render({ api: "/other", threadId: "B" })));
    assert.deepEqual(errors, []);
    assert.deepEqual(posts, ["/api/threads/A/messages", "/api/threads/B/messages", "/other/threads/B/messages"]);
  });
}

for (const outcome of ["snapshot-success", "snapshot-failure", "navigate-away"]) {
  test(`early send waits for initialization: ${outcome}`, async (t) => {
    const previousFetch = globalThis.fetch;
    const previousSource = globalThis.EventSource;
    const snapshot = Promise.withResolvers();
    const posts = [];
    let snapshotRequests = 0;
    globalThis.EventSource = class { static CLOSED = 2; constructor() { queueMicrotask(() => this.onopen?.()); } close() {} };
    globalThis.fetch = async (input, options) => {
      if (options?.method === "POST") { posts.push(input); throw new Error("send offline"); }
      if (input.includes("/threads/A/") && snapshotRequests++ === 0) return snapshot.promise;
      return Response.json({ thread: { id: "B" }, events: [] });
    };
    let view, root, request;
    function App(props) { view = useThread(props); return null; }
    t.after(async () => {
      if (root) await act(() => root.unmount());
      globalThis.fetch = previousFetch;
      globalThis.EventSource = previousSource;
    });
    await act(async () => { root = create(createElement(App, { api: "/api", threadId: "A" })); });
    await act(async () => { request = view.send("hello").catch(error => error); });
    assert.equal(posts.length, 0);
    if (outcome === "navigate-away") {
      await act(() => root.update(createElement(App, { api: "/api", threadId: "B" })));
      assert.equal((await request).message, "cave_react_thread_view_changed");
      assert.equal(posts.length, 0);
      assert.equal(view.thread.id, "B");
      assert.equal(view.error, null);
      snapshot.resolve(Response.json({ thread: { id: "A" }, events: [] }));
    } else {
      await act(async () => {
        snapshot.resolve(outcome === "snapshot-failure" ? new Response(null, { status: 503 }) : Response.json({ thread: { id: "A" }, events: [] }));
        await request;
      });
      assert.deepEqual(posts, ["/api/threads/A/messages"]);
      assert.equal(view.error.code, "send_failed");
      assert.equal(view.phase, "error");
      assert.equal(view.messages.some(message => message.optimistic), false);
    }
  });
}

test("view-change layout pagination cannot use the previous snapshot cursor", async (t) => {
  const app = await mount(t, view => { void view.loadOlder(); });
  assert.equal(app.pending.length, 0);
  await app.switch({ threadId: "B" });
  assert.equal(app.pending.length, 0);
  await app.switch({ api: "/other", threadId: "B" });
  assert.equal(app.pending.length, 0);
});

for (const recover of [true, false]) {
  test(`snapshot failure ${recover ? "recovers before sending and receives events" : "rejects sending before mutation when retry fails"}`, async (t) => {
    const previous = { fetch: globalThis.fetch, EventSource: globalThis.EventSource, requestAnimationFrame: globalThis.requestAnimationFrame };
    const sources = [], posts = [], frames = [];
    let snapshots = 0, view, root;
    globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
    globalThis.EventSource = class {
      static CLOSED = 2;
      constructor(url) { this.url = url; sources.push(this); queueMicrotask(() => this.onopen?.()); }
      close() {}
    };
    globalThis.fetch = async (url, options) => {
      if (options?.method === "POST") { posts.push(url); return Response.json({ inputId: "input-1" }); }
      snapshots++;
      if (snapshots === 1 || !recover) return new Response(null, { status: 503 });
      return Response.json({ thread: { id: "A" }, events: [], newestSeq: 50 });
    };
    function App() { view = useThread({ api: "/api", threadId: "A" }); return null; }
    t.after(async () => { if (root) await act(() => root.unmount()); Object.assign(globalThis, previous); });
    await act(async () => { root = create(createElement(App)); });
    assert.equal(view.error.code, "snapshot_failed");
    let result;
    await act(async () => { result = await view.send("hello").catch(error => error); });
    if (!recover) {
      assert.equal(posts.length, 0);
      assert.equal(result.message, "cave_react_thread_not_ready");
      assert.equal(posts.length, 0);
      assert.equal(view.phase, "error");
      assert.equal(view.messages.some(message => message.optimistic), false);
      return;
    }
    assert.deepEqual(posts, ["/api/threads/A/messages"]);
    assert.equal(sources.length, 1);
    assert.equal(snapshots, 2);
    assert.equal(sources[0].url, "/api/threads/A/events?after=50");
    await act(() => {
      for (const event of [{ seq: 51, type: "user.message", data: { text: "hello", input_id: "input-1" } }, { seq: 52, type: "turn.started", data: {} }, { seq: 53, type: "turn.terminal", data: {} }]) sources[0].onmessage({ data: JSON.stringify(event) });
      for (const frame of frames.splice(0)) frame();
    });
    assert.equal(view.error, null);
    assert.equal(view.phase, "idle");
    assert.equal(view.messages.length, 1);
    assert.equal(view.messages[0].optimistic, false);
  });
}

test("closed-stream recovery drops queued errors from the old connection", async (t) => {
  const previous = { fetch: globalThis.fetch, EventSource: globalThis.EventSource, requestAnimationFrame: globalThis.requestAnimationFrame };
  const sources = [], frames = [], posts = [];
  let view, root;
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
  globalThis.EventSource = class {
    static CLOSED = 2;
    constructor() { this.readyState = 1; sources.push(this); queueMicrotask(() => this.onopen?.()); }
    close() { this.readyState = 2; }
  };
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") { posts.push(url); return Response.json({}); }
    return Response.json({ thread: { id: "A" }, events: [], newestSeq: 50 });
  };
  function App() { view = useThread({ api: "/api", threadId: "A" }); return null; }
  t.after(async () => { if (root) await act(() => root.unmount()); Object.assign(globalThis, previous); });
  await act(async () => { root = create(createElement(App)); });
  sources[0].readyState = 2;
  await act(async () => {
    sources[0].onerror();
    await view.send("hello");
    sources[0].onerror();
    sources[0].onmessage({ data: JSON.stringify({ seq: 99, type: "user.message", data: { text: "retired stream" } }) });
    for (const frame of frames.splice(0)) frame();
  });
  assert.equal(sources.length, 2);
  assert.equal(posts.length, 1);
  assert.equal(view.error, null);
  assert.equal(view.phase, "sending");
  assert.equal(view.messages.some(message => message.text === "retired stream"), false);
});

test("concurrent sends share one recovery snapshot without deduplicating messages", async (t) => {
  const previous = { fetch: globalThis.fetch, EventSource: globalThis.EventSource };
  const recovery = Promise.withResolvers();
  let snapshots = 0, posts = 0, view, root;
  globalThis.EventSource = class { static CLOSED = 2; constructor() { queueMicrotask(() => this.onopen?.()); } close() {} };
  globalThis.fetch = async (_url, options) => {
    if (options?.method === "POST") { posts++; return Response.json({}); }
    if (++snapshots === 1) return new Response(null, { status: 503 });
    return recovery.promise;
  };
  function App() { view = useThread({ api: "/api", threadId: "A" }); return null; }
  t.after(async () => { if (root) await act(() => root.unmount()); Object.assign(globalThis, previous); });
  await act(async () => { root = create(createElement(App)); });
  let first, second;
  await act(async () => { first = view.send("same"); second = view.send("same"); });
  assert.equal(snapshots, 2);
  assert.equal(posts, 0);
  await act(async () => { recovery.resolve(Response.json({ thread: { id: "A" }, events: [] })); await Promise.all([first, second]); });
  assert.equal(posts, 2);
  assert.equal(view.messages.length, 2);
});

test("navigation settles a send waiting on a recovery snapshot", async (t) => {
  const previous = { fetch: globalThis.fetch, EventSource: globalThis.EventSource };
  const recovery = Promise.withResolvers();
  let snapshots = 0, posts = 0, view, root, result;
  globalThis.EventSource = class { static CLOSED = 2; constructor() { queueMicrotask(() => this.onopen?.()); } close() {} };
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") { posts++; return Response.json({}); }
    if (url.includes("/threads/B/")) return Response.json({ thread: { id: "B" }, events: [] });
    if (++snapshots === 1) return new Response(null, { status: 503 });
    return recovery.promise;
  };
  function App(props) { view = useThread(props); return null; }
  t.after(async () => { if (root) await act(() => root.unmount()); Object.assign(globalThis, previous); });
  await act(async () => { root = create(createElement(App, { api: "/api", threadId: "A" })); });
  await act(async () => { void view.send("hello").catch(error => { result = error; }); });
  assert.equal(snapshots, 2);
  await act(async () => root.update(createElement(App, { api: "/api", threadId: "B" })));
  assert.equal(result?.message, "cave_react_thread_view_changed");
  assert.equal(posts, 0);
  await act(async () => { recovery.resolve(Response.json({ thread: { id: "A" }, events: [] })); });
  assert.equal(view.thread.id, "B");
  assert.equal(view.error, null);
  assert.equal(posts, 0);
});
