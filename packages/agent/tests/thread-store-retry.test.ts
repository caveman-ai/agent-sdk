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
