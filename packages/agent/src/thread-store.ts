/**
 * Pluggable durable ThreadStore implementations (`MemoryThreadStore`, `JsonlThreadStore`)
 * with windowed snapshot hydration, backward history paging, bounded LRU hot caching,
 * and strict exclusion of ephemeral streaming delta events from durable journals.
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CavemanError, isEphemeralEvent, type InteractionMode, type SessionEvent } from "./types.ts";

const SAFE_THREAD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function assertSafeThreadId(threadId: string): void {
  if (!SAFE_THREAD_ID_RE.test(threadId) || threadId === "." || threadId === "..") {
    throw new CavemanError("input_invalid", `Invalid threadId: ${JSON.stringify(threadId)}`);
  }
}

export interface ThreadRecord {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly parentThreadId?: string;
  readonly sourceThreadId?: string;
  readonly model?: string;
  readonly interactionMode: InteractionMode;
  readonly backend: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface CreateThreadInput {
  readonly id?: string;
  readonly title?: string;
  readonly parentThreadId?: string;
  readonly sourceThreadId?: string;
  readonly model?: string;
  readonly interactionMode?: InteractionMode;
  readonly backend?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface UpdateThreadPatch {
  readonly title?: string;
  readonly model?: string;
  readonly interactionMode?: InteractionMode;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface ThreadSnapshotWindow {
  readonly thread: ThreadRecord;
  readonly events: ReadonlyArray<SessionEvent>;
  readonly totalEvents: number;
  readonly hasMoreBefore: boolean;
  readonly oldestSeq: number | null;
  readonly newestSeq: number | null;
}

export interface ThreadHistoryPage {
  readonly events: ReadonlyArray<SessionEvent>;
  readonly hasMoreBefore: boolean;
  readonly oldestSeq: number | null;
}

export interface ThreadStore {
  createThread(input?: CreateThreadInput): Promise<ThreadRecord>;
  getThread(threadId: string): Promise<ThreadRecord | undefined>;
  listThreads(): Promise<ReadonlyArray<ThreadRecord>>;
  updateThread(threadId: string, patch: UpdateThreadPatch): Promise<ThreadRecord>;
  deleteThread(threadId: string): Promise<void>;
  /** Appends one durable event (idempotent by seq). Ephemeral delta events are ignored. */
  appendEvent(threadId: string, event: SessionEvent): Promise<void>;
  /** Returns the latest `tail` durable events for fast initial hydration without cursor-0 replay. */
  getSnapshotWindow(threadId: string, options?: { readonly tail?: number }): Promise<ThreadSnapshotWindow | undefined>;
  /** Backward pagination for scrolling up through older thread history. */
  getHistoryPage(
    threadId: string,
    options: { readonly beforeSeq: number; readonly limit?: number },
  ): Promise<ThreadHistoryPage>;
  /** Returns durable events strictly after `afterSeq` (for SSE/WS reconnect resume). */
  getEventsAfter(threadId: string, afterSeq: number): Promise<ReadonlyArray<SessionEvent>>;
  /** Creates a new thread containing durable events copied up to `upToSeq` (inclusive). */
  forkThread(
    sourceThreadId: string,
    options?: { readonly id?: string; readonly upToSeq?: number; readonly title?: string },
  ): Promise<ThreadRecord>;
}

const DEFAULT_TAIL = 80;

function sliceWindow(
  thread: ThreadRecord,
  all: ReadonlyArray<SessionEvent>,
  tail = DEFAULT_TAIL,
): ThreadSnapshotWindow {
  const limit = Math.max(1, Math.min(2000, Math.floor(tail)));
  const start = Math.max(0, all.length - limit);
  const events = all.slice(start);
  return {
    thread,
    events,
    totalEvents: all.length,
    hasMoreBefore: start > 0,
    oldestSeq: events.length > 0 ? events[0]!.seq : null,
    newestSeq: events.length > 0 ? events[events.length - 1]!.seq : null,
  };
}

function sliceHistoryPage(
  all: ReadonlyArray<SessionEvent>,
  beforeSeq: number,
  limit = DEFAULT_TAIL,
): ThreadHistoryPage {
  const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
  const eligible = all.filter((e) => e.seq < beforeSeq);
  const start = Math.max(0, eligible.length - safeLimit);
  const events = eligible.slice(start);
  return {
    events,
    hasMoreBefore: start > 0,
    oldestSeq: events.length > 0 ? events[0]!.seq : null,
  };
}

const threadExists = (id: string) => new CavemanError("thread_exists", `Thread already exists: ${id}`);

/** For whoever only needs the thread to be there: another request may have made it first. */
export const unlessThreadExists = (failure: unknown): void => {
  if (!(failure instanceof CavemanError && failure.code === "thread_exists")) throw failure;
};

export class MemoryThreadStore implements ThreadStore {
  private readonly threads = new Map<string, ThreadRecord>();
  private readonly logs = new Map<string, SessionEvent[]>();

  async createThread(input: CreateThreadInput = {}): Promise<ThreadRecord> {
    const id = input.id ?? `thr_${randomUUID().slice(0, 12)}`;
    assertSafeThreadId(id);
    if (this.threads.has(id)) {
      throw threadExists(id);
    }
    const now = new Date().toISOString();
    const record: ThreadRecord = {
      id,
      title: input.title ?? "New thread",
      createdAt: now,
      updatedAt: now,
      ...(input.parentThreadId === undefined ? {} : { parentThreadId: input.parentThreadId }),
      ...(input.sourceThreadId === undefined ? {} : { sourceThreadId: input.sourceThreadId }),
      ...(input.model === undefined ? {} : { model: input.model }),
      interactionMode: input.interactionMode ?? "default",
      backend: input.backend ?? "in-process",
      ...(input.metadata === undefined ? {} : { metadata: { ...input.metadata } }),
    };
    this.threads.set(id, record);
    this.logs.set(id, []);
    return record;
  }

  async getThread(threadId: string): Promise<ThreadRecord | undefined> {
    return this.threads.get(threadId);
  }

  async listThreads(): Promise<ReadonlyArray<ThreadRecord>> {
    return [...this.threads.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async updateThread(threadId: string, patch: UpdateThreadPatch): Promise<ThreadRecord> {
    const existing = this.threads.get(threadId);
    if (!existing) throw new Error(`Thread not found: ${threadId}`);
    const updated: ThreadRecord = {
      ...existing,
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.model === undefined ? {} : { model: patch.model }),
      ...(patch.interactionMode === undefined ? {} : { interactionMode: patch.interactionMode }),
      ...(patch.metadata === undefined ? {} : { metadata: { ...patch.metadata } }),
      updatedAt: new Date().toISOString(),
    };
    this.threads.set(threadId, updated);
    return updated;
  }

  async deleteThread(threadId: string): Promise<void> {
    this.threads.delete(threadId);
    this.logs.delete(threadId);
  }

  async appendEvent(threadId: string, event: SessionEvent): Promise<void> {
    if (isEphemeralEvent(event)) return;
    const thread = this.threads.get(threadId);
    const log = this.logs.get(threadId);
    if (!thread || !log) throw new Error(`Thread not found: ${threadId}`);
    if (log.some((e) => e.seq === event.seq)) return;
    log.push(event);
    log.sort((a, b) => a.seq - b.seq);
    this.threads.set(threadId, { ...thread, updatedAt: new Date().toISOString() });
  }

  async getSnapshotWindow(
    threadId: string,
    options?: { readonly tail?: number },
  ): Promise<ThreadSnapshotWindow | undefined> {
    const thread = this.threads.get(threadId);
    const log = this.logs.get(threadId);
    if (!thread || !log) return undefined;
    return sliceWindow(thread, log, options?.tail);
  }

  async getHistoryPage(
    threadId: string,
    options: { readonly beforeSeq: number; readonly limit?: number },
  ): Promise<ThreadHistoryPage> {
    const log = this.logs.get(threadId) ?? [];
    return sliceHistoryPage(log, options.beforeSeq, options.limit);
  }

  async getEventsAfter(threadId: string, afterSeq: number): Promise<ReadonlyArray<SessionEvent>> {
    const log = this.logs.get(threadId) ?? [];
    return log.filter((e) => e.seq > afterSeq);
  }

  async forkThread(
    sourceThreadId: string,
    options: { readonly id?: string; readonly upToSeq?: number; readonly title?: string } = {},
  ): Promise<ThreadRecord> {
    const source = this.threads.get(sourceThreadId);
    const sourceLog = this.logs.get(sourceThreadId);
    if (!source || !sourceLog) throw new Error(`Source thread not found: ${sourceThreadId}`);
    const forked = await this.createThread({
      id: options.id,
      title: options.title ?? `${source.title} (fork)`,
      sourceThreadId,
      model: source.model,
      interactionMode: source.interactionMode,
      backend: source.backend,
      metadata: source.metadata,
    });
    const copied =
      options.upToSeq === undefined
        ? [...sourceLog]
        : sourceLog.filter((e) => e.seq <= options.upToSeq!);
    const nextSeq = copied.length > 0 ? copied[copied.length - 1]!.seq + 1 : 1;
    copied.push({
      seq: nextSeq,
      type: "thread.forked",
      created_at: new Date().toISOString(),
      data: {
        source_thread_id: sourceThreadId,
        ...(options.upToSeq === undefined ? {} : { source_turn_id: String(options.upToSeq) }),
      },
    });
    this.logs.set(forked.id, copied);
    return forked;
  }
}

export interface JsonlThreadStoreOptions {
  readonly dir: string;
  /** Maximum hot threads retained in the in-memory LRU cache (default `64`). */
  readonly maxCachedThreads?: number;
}

/**
 * Disk-backed append-only JSONL ThreadStore with atomic metadata writes and
 * a bounded LRU hot cache for O(1) snapshot hydration.
 */
export class JsonlThreadStore implements ThreadStore {
  private readonly dir: string;
  private readonly maxCachedThreads: number;
  private readonly cache = new Map<string, { thread: ThreadRecord; events: SessionEvent[]; needsRepair: boolean }>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options: JsonlThreadStoreOptions) {
    this.dir = resolve(options.dir);
    this.maxCachedThreads = Math.max(4, options.maxCachedThreads ?? 64);
  }

  private withThreadLock<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(threadId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    // Lock bookkeeping must not create a second, unobserved rejection.
    const cleanup = run.then(() => undefined, () => undefined).finally(() => {
      if (this.locks.get(threadId) === cleanup) this.locks.delete(threadId);
    });
    this.locks.set(threadId, cleanup);
    return run;
  }

  private threadDir(threadId: string): string {
    assertSafeThreadId(threadId);
    return join(this.dir, threadId);
  }

  private metaPath(threadId: string): string {
    return join(this.threadDir(threadId), "meta.json");
  }

  private eventsPath(threadId: string): string {
    return join(this.threadDir(threadId), "events.jsonl");
  }

  private touchCache(threadId: string, entry: { thread: ThreadRecord; events: SessionEvent[]; needsRepair: boolean }): void {
    if (this.cache.has(threadId)) this.cache.delete(threadId);
    this.cache.set(threadId, entry);
    if (this.cache.size > this.maxCachedThreads) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  private async writeMetaAtomic(thread: ThreadRecord): Promise<void> {
    const dir = this.threadDir(thread.id);
    await mkdir(dir, { recursive: true });
    const target = this.metaPath(thread.id);
    const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, JSON.stringify(thread, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, target);
  }

  private async writeEventsAtomic(threadId: string, events: ReadonlyArray<SessionEvent>): Promise<void> {
    const dir = this.threadDir(threadId);
    await mkdir(dir, { recursive: true });
    const target = this.eventsPath(threadId);
    const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
    const payload = events.length > 0 ? events.map((e) => JSON.stringify(e)).join("\n") + "\n" : "";
    await writeFile(tmp, payload, { mode: 0o600 });
    await rename(tmp, target);
  }

  private load(threadId: string): Promise<{ thread: ThreadRecord; events: SessionEvent[]; needsRepair: boolean } | undefined> {
    // A reader must not cache a clean snapshot while an append can still leave
    // a torn tail. Share the writer lock, including after LRU eviction.
    return this.withThreadLock(threadId, () => this.loadUnlocked(threadId));
  }

  private async loadUnlocked(threadId: string): Promise<{ thread: ThreadRecord; events: SessionEvent[]; needsRepair: boolean } | undefined> {
    assertSafeThreadId(threadId);
    const cached = this.cache.get(threadId);
    if (cached) {
      this.touchCache(threadId, cached);
      return cached;
    }
    let metaRaw: string;
    try {
      metaRaw = await readFile(this.metaPath(threadId), "utf8");
    } catch {
      return undefined;
    }
    const thread = JSON.parse(metaRaw) as ThreadRecord;
    const events: SessionEvent[] = [];
    let needsRepair = false;
    try {
      const raw = await readFile(this.eventsPath(threadId), "utf8");
      if (raw.length > 0 && !raw.endsWith("\n")) {
        needsRepair = true;
      }
      const lines = raw.split("\n");
      const seen = new Set<number>();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as SessionEvent;
          if (!seen.has(parsed.seq)) {
            seen.add(parsed.seq);
            events.push(parsed);
          } else {
            needsRepair = true;
          }
        } catch {
          // Truncated/corrupted trailing record from an unclean crash: mark for atomic repair before next append.
          needsRepair = true;
        }
      }
      events.sort((a, b) => a.seq - b.seq);
    } catch (error) {
      // Only a missing journal is empty. Never cache unreadable history as an
      // empty repair source: a later retry must reload the actual journal.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const entry = { thread, events, needsRepair };
    this.touchCache(threadId, entry);
    return entry;
  }

  async createThread(input: CreateThreadInput = {}): Promise<ThreadRecord> {
    const id = input.id ?? `thr_${randomUUID().slice(0, 12)}`;
    assertSafeThreadId(id);
    // One at a time for an id, or two could both find it free and the second write take the first one's thread.
    return this.withThreadLock(id, () => this.createUnlocked(id, input));
  }

  private async createUnlocked(id: string, input: CreateThreadInput): Promise<ThreadRecord> {
    if (await this.loadUnlocked(id)) throw threadExists(id);
    const now = new Date().toISOString();
    const record: ThreadRecord = {
      id,
      title: input.title ?? "New thread",
      createdAt: now,
      updatedAt: now,
      ...(input.parentThreadId === undefined ? {} : { parentThreadId: input.parentThreadId }),
      ...(input.sourceThreadId === undefined ? {} : { sourceThreadId: input.sourceThreadId }),
      ...(input.model === undefined ? {} : { model: input.model }),
      interactionMode: input.interactionMode ?? "default",
      backend: input.backend ?? "in-process",
      ...(input.metadata === undefined ? {} : { metadata: { ...input.metadata } }),
    };
    await this.writeMetaAtomic(record);
    this.touchCache(id, { thread: record, events: [], needsRepair: false });
    return record;
  }

  async getThread(threadId: string): Promise<ThreadRecord | undefined> {
    return (await this.load(threadId))?.thread;
  }

  async listThreads(): Promise<ReadonlyArray<ThreadRecord>> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch {
      return [];
    }
    const records: ThreadRecord[] = [];
    for (const name of entries) {
      if (!SAFE_THREAD_ID_RE.test(name)) continue;
      const loaded = await this.getThread(name);
      if (loaded) records.push(loaded);
    }
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async updateThread(threadId: string, patch: UpdateThreadPatch): Promise<ThreadRecord> {
    const entry = await this.load(threadId);
    if (!entry) throw new Error(`Thread not found: ${threadId}`);
    const updated: ThreadRecord = {
      ...entry.thread,
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.model === undefined ? {} : { model: patch.model }),
      ...(patch.interactionMode === undefined ? {} : { interactionMode: patch.interactionMode }),
      ...(patch.metadata === undefined ? {} : { metadata: { ...patch.metadata } }),
      updatedAt: new Date().toISOString(),
    };
    entry.thread = updated;
    await this.writeMetaAtomic(updated);
    this.touchCache(threadId, entry);
    return updated;
  }

  async deleteThread(threadId: string): Promise<void> {
    assertSafeThreadId(threadId);
    this.cache.delete(threadId);
    await rm(this.threadDir(threadId), { recursive: true, force: true });
  }

  async appendEvent(threadId: string, event: SessionEvent): Promise<void> {
    if (isEphemeralEvent(event)) return;
    await this.withThreadLock(threadId, async () => {
      const entry = await this.loadUnlocked(threadId);
      if (!entry) throw new Error(`Thread not found: ${threadId}`);
      if (entry.events.some((e) => e.seq === event.seq)) return;
      if (entry.needsRepair) {
        // Repair any missing trailing newline or truncated crash fragment atomically before appending.
        await this.writeEventsAtomic(threadId, entry.events);
        entry.needsRepair = false;
      }
      await mkdir(this.threadDir(threadId), { recursive: true });
      const path = this.eventsPath(threadId);
      const beforeSize = await stat(path).then((info) => info.size, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return 0;
        throw error;
      });
      try {
        await appendFile(path, JSON.stringify(event) + "\n", { mode: 0o600 });
      } catch (error) {
        // Roll back only this append's tail while holding the thread lock.
        // Truncation needs no second copy of history on a nearly full disk.
        try {
          await truncate(path, beforeSize);
        } catch {
          // If rollback is unavailable, retain the known durable prefix for
          // the existing repair path before another append can be attempted.
          entry.needsRepair = true;
        }
        throw error;
      }
      // Publish to the cache only after persistence succeeds. Otherwise a retry
      // of a failed write is mistaken for an already-durable duplicate.
      entry.events.push(event);
      entry.events.sort((a, b) => a.seq - b.seq);
      entry.thread = { ...entry.thread, updatedAt: new Date().toISOString() };
      await this.writeMetaAtomic(entry.thread);
      this.touchCache(threadId, entry);
    });
  }

  async getSnapshotWindow(
    threadId: string,
    options?: { readonly tail?: number },
  ): Promise<ThreadSnapshotWindow | undefined> {
    const entry = await this.load(threadId);
    if (!entry) return undefined;
    return sliceWindow(entry.thread, entry.events, options?.tail);
  }

  async getHistoryPage(
    threadId: string,
    options: { readonly beforeSeq: number; readonly limit?: number },
  ): Promise<ThreadHistoryPage> {
    const entry = await this.load(threadId);
    if (!entry) return { events: [], hasMoreBefore: false, oldestSeq: null };
    return sliceHistoryPage(entry.events, options.beforeSeq, options.limit);
  }

  async getEventsAfter(threadId: string, afterSeq: number): Promise<ReadonlyArray<SessionEvent>> {
    const entry = await this.load(threadId);
    if (!entry) return [];
    return entry.events.filter((e) => e.seq > afterSeq);
  }

  async forkThread(
    sourceThreadId: string,
    options: { readonly id?: string; readonly upToSeq?: number; readonly title?: string } = {},
  ): Promise<ThreadRecord> {
    const source = await this.load(sourceThreadId);
    if (!source) throw new Error(`Source thread not found: ${sourceThreadId}`);
    const forked = await this.createThread({
      id: options.id,
      title: options.title ?? `${source.thread.title} (fork)`,
      sourceThreadId,
      model: source.thread.model,
      interactionMode: source.thread.interactionMode,
      backend: source.thread.backend,
      metadata: source.thread.metadata,
    });
    const copied =
      options.upToSeq === undefined
        ? [...source.events]
        : source.events.filter((e) => e.seq <= options.upToSeq!);
    const nextSeq = copied.length > 0 ? copied[copied.length - 1]!.seq + 1 : 1;
    copied.push({
      seq: nextSeq,
      type: "thread.forked",
      created_at: new Date().toISOString(),
      data: {
        source_thread_id: sourceThreadId,
        ...(options.upToSeq === undefined ? {} : { source_turn_id: String(options.upToSeq) }),
      },
    });
    await this.writeEventsAtomic(forked.id, copied);
    this.touchCache(forked.id, { thread: forked, events: copied, needsRepair: false });
    return forked;
  }
}
