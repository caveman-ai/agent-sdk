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
  globalThis.EventSource = class { static CLOSED = 2; close() {} };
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
  await act(() => { root = create(createElement(App, { api: "/api", threadId: "A" })); });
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
    globalThis.EventSource = class { static CLOSED = 2; close() {} };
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
    await act(() => { root = create(render({ api: "/api", threadId: "A" })); });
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
    globalThis.EventSource = class { static CLOSED = 2; close() {} };
    globalThis.fetch = async (input, options) => {
      if (options?.method === "POST") { posts.push(input); throw new Error("send offline"); }
      if (input.includes("/threads/A/")) return snapshot.promise;
      return Response.json({ thread: { id: "B" }, events: [] });
    };
    let view, root, request;
    function App(props) { view = useThread(props); return null; }
    t.after(async () => {
      if (root) await act(() => root.unmount());
      globalThis.fetch = previousFetch;
      globalThis.EventSource = previousSource;
    });
    await act(() => { root = create(createElement(App, { api: "/api", threadId: "A" })); });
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
