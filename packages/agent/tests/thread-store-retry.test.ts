import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlThreadStore, type SessionEvent } from "../dist/index.js";

const event = (seq: number): SessionEvent => ({
  seq,
  type: "agent.message",
  created_at: "2026-12-05T00:00:00Z",
  data: { text: `message ${seq}` },
});

for (const count of [1, 3]) {
  test(`JSONL store retries ${count} failed append(s) after filesystem recovery`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-jsonl-retry-"));
    try {
      const store = new JsonlThreadStore({ dir });
      await store.createThread({ id: "retry" });
      const logPath = join(dir, "retry", "events.jsonl");
      await mkdir(logPath); // Deterministic write refusal; works even as root.
      const events = Array.from({ length: count }, (_, i) => event(i + 1));
      await Promise.all(events.map((ev) =>
        assert.rejects(store.appendEvent("retry", ev), { code: "EISDIR" }),
      ));
      // An orphaned rejection in lock cleanup fails the node:test runner here.
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(await store.getEventsAfter("retry", 0), []);
      await rm(logPath, { recursive: true });
      await Promise.all(events.map((ev) => store.appendEvent("retry", ev)));
      await Promise.all(events.map((ev) => store.appendEvent("retry", ev)));
      assert.deepEqual(await store.getEventsAfter("retry", 0), events);
      const reopened = new JsonlThreadStore({ dir });
      assert.deepEqual(await reopened.getEventsAfter("retry", 0), events);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("JSONL store removes a partial failed append before retrying", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-jsonl-partial-"));
  const originalAppend = fs.appendFile;
  try {
    const store = new JsonlThreadStore({ dir });
    await store.createThread({ id: "retry" });
    await store.appendEvent("retry", event(1));
    const logPath = join(dir, "retry", "events.jsonl");
    const failure = Object.assign(new Error("simulated disk full after partial write"), { code: "ENOSPC" });
    const mock = t.mock.method(fs, "appendFile", async (...args: Parameters<typeof fs.appendFile>) => {
      if (args[0] !== logPath) return originalAppend(...args);
      await originalAppend(logPath, String(args[1]).slice(0, 13), args[2]);
      throw failure;
    });
    syncBuiltinESMExports();
    await assert.rejects(store.appendEvent("retry", event(2)), { code: "ENOSPC" });
    mock.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(await store.getEventsAfter("retry", 0), [event(1)]);
    await store.appendEvent("retry", event(2));
    const reopened = new JsonlThreadStore({ dir });
    assert.deepEqual(await reopened.getEventsAfter("retry", 0), [event(1), event(2)]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});


test("JSONL store preserves cold history after journal access recovers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-jsonl-access-"));
  const read = fs.readFile;
  const append = fs.appendFile;
  try {
    const initial = new JsonlThreadStore({ dir });
    await initial.createThread({ id: "retry" });
    await initial.appendEvent("retry", event(1));
    const logPath = join(dir, "retry", "events.jsonl");
    const failure = Object.assign(new Error("journal inaccessible"), { code: "EACCES" });
    t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
      if (args[0] === logPath) throw failure;
      return read(...args);
    });
    t.mock.method(fs, "appendFile", async (...args: Parameters<typeof fs.appendFile>) => {
      if (args[0] === logPath) throw failure;
      return append(...args);
    });
    syncBuiltinESMExports();
    const cold = new JsonlThreadStore({ dir });
    await assert.rejects(cold.appendEvent("retry", event(2)), { code: "EACCES" });
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cold.appendEvent("retry", event(2));
    assert.deepEqual(await new JsonlThreadStore({ dir }).getEventsAfter("retry", 0), [event(1), event(2)]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const partial of [false, true]) {
  test(`JSONL retry needs no duplicate journal space (partial=${partial})`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "agent-jsonl-space-"));
    const append = fs.appendFile;
    const write = fs.writeFile;
    try {
      const store = new JsonlThreadStore({ dir });
      await store.createThread({ id: "retry" });
      await store.appendEvent("retry", event(1));
      const logPath = join(dir, "retry", "events.jsonl");
      const failure = Object.assign(new Error("disk full"), { code: "ENOSPC" });
      const mock = t.mock.method(fs, "appendFile", async (...args: Parameters<typeof fs.appendFile>) => {
        if (args[0] !== logPath) return append(...args);
        if (partial) await append(logPath, String(args[1]).slice(0, 13), args[2]);
        throw failure;
      });
      syncBuiltinESMExports();
      await assert.rejects(store.appendEvent("retry", event(2)), { code: "ENOSPC" });
      mock.mock.restore();
      t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
        if (String(args[0]).startsWith(logPath + ".")) throw failure;
        return write(...args);
      });
      syncBuiltinESMExports();
      await store.appendEvent("retry", event(2));
      assert.deepEqual(await new JsonlThreadStore({ dir }).getEventsAfter("retry", 0), [event(1), event(2)]);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(dir, { recursive: true, force: true });
    }
  });
}


test("JSONL repair survives cache churn while a failed append is pending", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-jsonl-churn-"));
  const append = fs.appendFile;
  const truncate = fs.truncate;
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  try {
    const store = new JsonlThreadStore({ dir, maxCachedThreads: 4 });
    await store.createThread({ id: "retry" });
    await store.appendEvent("retry", event(1));
    const logPath = join(dir, "retry", "events.jsonl");
    const failure = Object.assign(new Error("partial write and rollback unavailable"), { code: "EIO" });
    t.mock.method(fs, "appendFile", async (...args: Parameters<typeof fs.appendFile>) => {
      if (args[0] !== logPath) return append(...args);
      entered();
      await resume;
      await append(logPath, String(args[1]).slice(0, 13), args[2]);
      throw failure;
    });
    t.mock.method(fs, "truncate", async (...args: Parameters<typeof fs.truncate>) => {
      if (args[0] === logPath) throw failure;
      return truncate(...args);
    });
    syncBuiltinESMExports();
    const rejected = assert.rejects(store.appendEvent("retry", event(2)), { code: "EIO" });
    await started;
    // Force LRU churn, then read a clean snapshot while the append is paused.
    for (let i = 0; i < 8; i++) await store.createThread({ id: `other-${i}` });
    const concurrentRead = store.getEventsAfter("retry", 0);
    // Let a non-serialized reader capture the clean pre-write snapshot.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    release();
    await rejected;
    assert.deepEqual(await concurrentRead, [event(1)]);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await store.appendEvent("retry", event(2));
    assert.deepEqual(await new JsonlThreadStore({ dir }).getEventsAfter("retry", 0), [event(1), event(2)]);
  } finally {
    release();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test("JSONL store accepts one concurrent creation per thread ID", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-jsonl-create-"));
  try {
    const store = new JsonlThreadStore({ dir });
    const results = await Promise.allSettled(
      ["first", "second", "third", "fourth"].map((title) => store.createThread({ id: "shared", title })),
    );
    const created = results.filter((result) => result.status === "fulfilled");
    assert.equal(created.length, 1);
    for (const result of results) {
      if (result.status === "rejected") assert.match(result.reason.message, /^Thread already exists: shared$/);
    }
    const winner = created[0]!.value;
    assert.deepEqual(await store.getThread("shared"), winner);
    assert.deepEqual(await new JsonlThreadStore({ dir }).getThread("shared"), winner);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
