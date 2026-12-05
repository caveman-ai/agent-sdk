/**
 * Host-agnostic multi-thread workstation runtime (`createThreadRuntime`), with built-in
 * `createInProcessBackend` (Harness + LocalEnv/WorktreeEnv + ParetoRouter + planning/subagents)
 * and `createCloudBackend` (Caveman Cloud Agents API via @caveman-ai/sdk/agents).
 *
 * Key invariants:
 *  - Durable `SessionEvent`s are persisted idempotently to `ThreadStore` (never raw streaming deltas).
 *  - Ephemeral streaming deltas (`agent.message.delta`, `agent.thinking.delta`,
 *    `agent.tool_output.delta`, `plan.delta`) flow through `LiveEventCoalescer` (default 50ms)
 *    to live subscribers without bloating durable journals or remote event stores.
 *  - Per-thread turns execute strictly serialized with cooperative queue/steer/abort handling.
 */
import { randomUUID } from "node:crypto";
import {
  appLoadoutFor,
  appLoadouts,
  HarnessSession,
  LocalEnv,
  portableMessages,
  resolveHarnessModel,
  type ExecEnv,
  type GateConfig,
  type GateProvider,
  type GateRule,
  type HarnessModel,
  type HarnessStreamFn,
  type ParetoRouter,
  type SessionEvent as HarnessSessionEvent,
  type WorktreeEnv,
} from "@caveman-ai/harness";
import { Agents } from "@caveman-ai/sdk/agents";
import type { AgentDefinition } from "./agent.ts";
import { agentFileText } from "./agent.ts";
import { startCloud } from "./cloud.ts";
import { LiveEventCoalescer } from "./coalescer.ts";
import type { Transport } from "./session.ts";
import {
  MemoryThreadStore,
  type CreateThreadInput,
  type ThreadHistoryPage,
  type ThreadRecord,
  type ThreadSnapshotWindow,
  type ThreadStore,
} from "./thread-store.ts";
import {
  CavemanError,
  isEphemeralEvent,
  ZERO_USAGE,
  type ApprovalAsk,
  type EphemeralDeltaEvent,
  type InteractionMode,
  type LiveSessionEvent,
  type ModelDescriptor,
  type PlanStep,
  type ProviderCapabilities,
  type QuestionAsk,
  type SessionEvent,
  type StopReason,
  type StructuredQuestion,
  type Usage,
} from "./types.ts";

export interface QueuedMessage {
  readonly inputId: string;
  readonly text: string;
  readonly mode: "follow_up" | "steer";
  readonly model?: string;
  readonly interactionMode?: InteractionMode;
  readonly createdAt: string;
}

export interface SendMessageOptions {
  readonly mode?: "follow_up" | "steer";
  readonly model?: string;
  readonly interactionMode?: InteractionMode;
  readonly developerContext?: string;
  readonly systemContext?: string;
}

export interface SendMessageReceipt {
  readonly inputId: string;
  readonly queued: boolean;
  readonly mode: "follow_up" | "steer";
}

export interface BackendTurnContext {
  readonly thread: ThreadRecord;
  readonly turnId: string;
  readonly inputId: string;
  readonly text: string;
  readonly model?: string;
  readonly interactionMode: InteractionMode;
  readonly developerContext?: string;
  readonly systemContext?: string;
  /** Durable prior conversation turns in this thread (including copied history on forked/reopened threads). */
  readonly priorMessages: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>;
  readonly signal: AbortSignal;
  /** Emits a durable event (persisted to ThreadStore + forwarded to subscribers). */
  readonly emitDurable: <T extends SessionEvent["type"]>(
    type: T,
    data: Extract<SessionEvent, { readonly type: T }>["data"],
  ) => Promise<void>;
  /** Emits a high-frequency ephemeral streaming delta (coalesced on live stream, never persisted). */
  readonly emitDelta: <T extends EphemeralDeltaEvent["type"]>(
    type: T,
    data: Extract<EphemeralDeltaEvent, { readonly type: T }>["data"],
  ) => void;
  /** Parks the running turn until the caller resolves an interactive approval ask. */
  readonly requestApproval: (ask: Omit<ApprovalAsk, "ask_id" | "kind">) => Promise<{
    readonly decision: "allow" | "deny";
    readonly message?: string;
  }>;
  /** Parks the running turn until the caller answers structured question(s). */
  readonly requestQuestion: (ask: {
    readonly question: string;
    readonly options?: ReadonlyArray<string>;
    readonly questions?: ReadonlyArray<StructuredQuestion>;
  }) => Promise<{
    readonly text: string;
    readonly answers: Readonly<Record<string, string | ReadonlyArray<string>>>;
  }>;
  /** Emits `plan.proposed` and optionally awaits plan decision when caller pauses for sign-off. */
  readonly proposePlan: (input: { readonly title?: string; readonly plan: string }) => Promise<{
    readonly planId: string;
    readonly decision?: "approve" | "revise" | "reject";
    readonly feedback?: string;
  }>;
  /** Spawns a child thread in the same ThreadRuntime and waits for its final response. */
  readonly spawnSubagent: (input: {
    readonly title?: string;
    readonly task: string;
    readonly model?: string;
  }) => Promise<{ readonly threadId: string; readonly output: string; readonly usage?: Usage }>;
  /** Consumes any pending steering messages injected mid-turn. */
  readonly drainSteers: () => ReadonlyArray<QueuedMessage>;
}

export interface BackendTurnOutcome {
  readonly stopReason: StopReason;
  readonly text?: string;
  readonly usage?: Usage;
}

export interface ThreadBackend {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  readonly models?: ReadonlyArray<ModelDescriptor>;
  runTurn(ctx: BackendTurnContext): Promise<BackendTurnOutcome>;
  /** Stops active work without destroying retained workspace/checkpoints (used by forceStop). */
  abortThread?(threadId: string): Promise<void>;
  createCheckpoint?(threadId: string, label?: string): Promise<{ readonly id: string; readonly ref: string; readonly label?: string } | undefined>;
  rollback?(threadId: string, checkpointId: string): Promise<void>;
  /** Explicitly disposes backend session and workspace resources (used by deleteThread / runtime.close). */
  closeThread?(threadId: string): Promise<void>;
  close?(): Promise<void>;
}

export interface ThreadRuntimeOptions {
  readonly backend: ThreadBackend;
  readonly store?: ThreadStore;
  /** Default live delta coalescing window in milliseconds (default `50`). */
  readonly coalesceMs?: number;
  /** Default wait before escalating cooperative abort when force-stopping (default `1500` ms). */
  readonly forceStopGraceMs?: number;
}

interface PendingAsk {
  readonly kind: "approval" | "question" | "plan";
  readonly resolve: (value: any) => void;
  readonly reject: (error: Error) => void;
}

interface ActiveThreadState {
  initialized: boolean;
  deleted: boolean;
  running: boolean;
  seq: number;
  deltaSeq: number;
  currentTurnId: string | null;
  abortController: AbortController | null;
  queue: QueuedMessage[];
  pendingAsks: Map<string, PendingAsk>;
  subscribers: Set<{ coalescer: LiveEventCoalescer; listener: (ev: LiveSessionEvent) => void }>;
  drainPromise: Promise<void> | null;
}

export interface ThreadRuntime {
  readonly backend: ThreadBackend;
  readonly store: ThreadStore;
  readonly capabilities: ProviderCapabilities;
  readonly models: ReadonlyArray<ModelDescriptor>;
  createThread(input?: CreateThreadInput): Promise<ThreadRecord>;
  getThread(threadId: string): Promise<ThreadRecord | undefined>;
  listThreads(): Promise<ReadonlyArray<ThreadRecord>>;
  deleteThread(threadId: string): Promise<void>;
  getSnapshotWindow(threadId: string, options?: { readonly tail?: number }): Promise<ThreadSnapshotWindow | undefined>;
  getHistoryPage(threadId: string, options: { readonly beforeSeq: number; readonly limit?: number }): Promise<ThreadHistoryPage>;
  getEventsAfter(threadId: string, afterSeq: number): Promise<ReadonlyArray<SessionEvent>>;
  getQueue(threadId: string): ReadonlyArray<QueuedMessage>;
  send(threadId: string, text: string, options?: SendMessageOptions): Promise<SendMessageReceipt>;
  /** Sends a message and resolves once the turn it triggered finishes (useful for programmatic callers & subagents). */
  sendAndWait(threadId: string, text: string, options?: SendMessageOptions): Promise<BackendTurnOutcome>;
  editQueued(threadId: string, inputId: string, text: string): boolean;
  removeQueued(threadId: string, inputId: string): boolean;
  interrupt(threadId: string): Promise<void>;
  forceStop(threadId: string): Promise<void>;
  resolveApproval(threadId: string, askId: string, decision: "allow" | "deny", message?: string): boolean;
  answerQuestion(
    threadId: string,
    askId: string,
    answer: { readonly text: string; readonly answers?: Readonly<Record<string, string | ReadonlyArray<string>>> },
  ): boolean;
  decidePlan(threadId: string, planId: string, decision: "approve" | "revise" | "reject", feedback?: string): Promise<boolean>;
  createCheckpoint(threadId: string, label?: string): Promise<{ readonly id: string; readonly ref: string; readonly label?: string } | undefined>;
  rollback(threadId: string, checkpointId: string): Promise<void>;
  fork(threadId: string, options?: { readonly id?: string; readonly upToSeq?: number; readonly title?: string }): Promise<ThreadRecord>;
  subscribe(
    threadId: string,
    listener: (event: LiveSessionEvent) => void,
    options?: { readonly coalesceMs?: number },
  ): () => void;
  close(): Promise<void>;
}

export function createThreadRuntime(options: ThreadRuntimeOptions): ThreadRuntime {
  const store = options.store ?? new MemoryThreadStore();
  const backend = options.backend;
  const defaultCoalesceMs = Math.max(0, options.coalesceMs ?? 50);
  const threads = new Map<string, ActiveThreadState>();
  const turnCompletionWaiters = new Map<string, { resolve: (out: BackendTurnOutcome) => void; reject: (err: Error) => void }>();

  const ensureActive = async (threadId: string): Promise<ActiveThreadState> => {
    let state = threads.get(threadId);
    if (state && state.initialized) return state;
    const snap = await store.getSnapshotWindow(threadId, { tail: 1 });
    if (state) {
      state.seq = Math.max(state.seq, snap?.newestSeq ?? 0);
      state.initialized = true;
      return state;
    }
    state = {
      initialized: true,
      deleted: false,
      running: false,
      seq: snap?.newestSeq ?? 0,
      deltaSeq: 0,
      currentTurnId: null,
      abortController: null,
      queue: [],
      pendingAsks: new Map(),
      subscribers: new Set(),
      drainPromise: null,
    };
    threads.set(threadId, state);
    return state;
  };

  const broadcast = (state: ActiveThreadState, event: LiveSessionEvent): void => {
    for (const sub of state.subscribers) {
      sub.coalescer.push(event);
    }
  };

  const emitDurable = async (
    threadId: string,
    state: ActiveThreadState,
    type: SessionEvent["type"],
    data: unknown,
  ): Promise<SessionEvent | undefined> => {
    if (state.deleted) return undefined;
    const event = {
      seq: ++state.seq,
      type,
      created_at: new Date().toISOString(),
      data,
    } as SessionEvent;
    try {
      await store.appendEvent(threadId, event);
    } catch {
      if (state.deleted) return undefined;
      throw new CavemanError("store_write_failed", `Failed to persist event ${type} for thread ${threadId}.`);
    }
    broadcast(state, event);
    return event;
  };

  const emitDelta = (
    state: ActiveThreadState,
    type: EphemeralDeltaEvent["type"],
    data: unknown,
  ): void => {
    const event = {
      seq: -(++state.deltaSeq),
      type,
      created_at: new Date().toISOString(),
      data,
    } as EphemeralDeltaEvent;
    broadcast(state, event);
  };

  const rejectAllPendingAsks = (state: ActiveThreadState, reason: string): void => {
    for (const [id, pending] of state.pendingAsks) {
      state.pendingAsks.delete(id);
      if (pending.kind === "approval") {
        pending.resolve({ decision: "deny", message: reason });
      } else {
        pending.reject(new CavemanError("interrupted", reason));
      }
    }
  };

  const drainQueue = (threadId: string, state: ActiveThreadState): void => {
    if (state.running) return;
    const next = state.queue.shift();
    if (!next) return;

    state.running = true;
    const run = (async () => {
      let current: QueuedMessage | undefined = next;
      while (current) {
        const msg = current;
        const turnId = `turn_${randomUUID().slice(0, 12)}`;
        state.currentTurnId = turnId;
        const abortController = new AbortController();
        state.abortController = abortController;

        const thread = await store.getThread(threadId);
        if (!thread || state.deleted) {
          turnCompletionWaiters.get(msg.inputId)?.reject(new CavemanError("thread_not_found", `Thread ${threadId} was deleted.`));
          turnCompletionWaiters.delete(msg.inputId);
          break;
        }

        // Snapshot durable prior messages before appending this turn's user.message (supports forks & restarts).
        const priorSnap = await store.getSnapshotWindow(threadId, { tail: 200 });
        const priorMessages: Array<{ readonly role: "user" | "assistant"; readonly text: string }> = [];
        for (const ev of priorSnap?.events ?? []) {
          if (ev.type === "user.message") priorMessages.push({ role: "user", text: ev.data.text });
          else if (ev.type === "agent.message") priorMessages.push({ role: "assistant", text: ev.data.text });
        }

        const effectiveMode = msg.interactionMode ?? thread.interactionMode;
        const effectiveModel = msg.model ?? thread.model;
        if (effectiveMode !== thread.interactionMode || effectiveModel !== thread.model) {
          await store.updateThread(threadId, {
            interactionMode: effectiveMode,
            ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
          });
        }

        await emitDurable(threadId, state, "user.message", {
          text: msg.text,
          origin: "user",
          input_id: msg.inputId,
        });
        await emitDurable(threadId, state, "turn.started", {
          turn_id: turnId,
          input_id: msg.inputId,
          ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
          interaction_mode: effectiveMode,
        });
        await emitDurable(threadId, state, "session.status", {
          status: "running",
          stop_reason: null,
          ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
        });

        let outcome: BackendTurnOutcome = { stopReason: "end_turn" };
        try {
          outcome = await backend.runTurn({
            thread: (await store.getThread(threadId)) ?? thread,
            turnId,
            inputId: msg.inputId,
            text: msg.text,
            ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
            interactionMode: effectiveMode,
            priorMessages,
            signal: abortController.signal,
            emitDurable: async (type, data) => {
              await emitDurable(threadId, state, type, data);
            },
            emitDelta: (type, data) => {
              emitDelta(state, type, data);
            },
            requestApproval: async (ask) => {
              const askId = `ask_${randomUUID().slice(0, 12)}`;
              await emitDurable(threadId, state, "requires_action", {
                ask_id: askId,
                kind: "approval",
                ...ask,
              });
              await emitDurable(threadId, state, "session.status", {
                status: "requires_action",
                stop_reason: null,
                ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
              });
              return new Promise<{ readonly decision: "allow" | "deny"; readonly message?: string }>((resolve, reject) => {
                state.pendingAsks.set(askId, { kind: "approval", resolve, reject });
              });
            },
            requestQuestion: async (ask) => {
              const askId = `ask_${randomUUID().slice(0, 12)}`;
              const payload: QuestionAsk = {
                ask_id: askId,
                kind: "question",
                question: ask.question,
                ...(ask.options === undefined ? {} : { options: ask.options }),
                ...(ask.questions === undefined ? {} : { questions: ask.questions }),
              };
              await emitDurable(threadId, state, "requires_action", payload);
              await emitDurable(threadId, state, "session.status", {
                status: "requires_action",
                stop_reason: null,
                ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
              });
              return new Promise((resolve, reject) => {
                state.pendingAsks.set(askId, { kind: "question", resolve, reject });
              });
            },
            proposePlan: async (input) => {
              const planId = `plan_${randomUUID().slice(0, 12)}`;
              await emitDurable(threadId, state, "plan.proposed", {
                plan_id: planId,
                ...(input.title === undefined ? {} : { title: input.title }),
                plan: input.plan,
                status: "pending",
                turn_id: turnId,
              });
              return { planId };
            },
            spawnSubagent: async (sub) => {
              const child = await runtime.createThread({
                title: sub.title ?? "Subagent",
                parentThreadId: threadId,
                model: sub.model ?? effectiveModel,
                backend: backend.name,
              });
              await emitDurable(threadId, state, "agent.subagent", {
                workspace_id: null,
                thread_id: child.id,
                title: child.title,
                status: "running",
              });
              try {
                const res = await runtime.sendAndWait(child.id, sub.task, {
                  ...(sub.model === undefined ? {} : { model: sub.model }),
                });
                await emitDurable(threadId, state, "agent.subagent", {
                  workspace_id: null,
                  thread_id: child.id,
                  title: child.title,
                  status: res.stopReason === "error" ? "failed" : "completed",
                  ...(res.text === undefined ? {} : { summary: res.text.slice(0, 500) }),
                });
                return { threadId: child.id, output: res.text ?? "", ...(res.usage === undefined ? {} : { usage: res.usage }) };
              } catch (err) {
                const msgText = err instanceof Error ? err.message : String(err);
                await emitDurable(threadId, state, "agent.subagent", {
                  workspace_id: null,
                  thread_id: child.id,
                  title: child.title,
                  status: "failed",
                  summary: msgText.slice(0, 500),
                });
                throw err;
              }
            },
            drainSteers: () => {
              const steers: QueuedMessage[] = [];
              const remaining: QueuedMessage[] = [];
              for (const item of state.queue) {
                if (item.mode === "steer") steers.push(item);
                else remaining.push(item);
              }
              state.queue = remaining;
              return steers;
            },
          });
        } catch (err) {
          const isAbort = abortController.signal.aborted || (err instanceof CavemanError && err.code === "interrupted");
          if (isAbort) {
            outcome = { stopReason: "interrupted" };
          } else {
            const code = err instanceof CavemanError ? err.code : "turn_failed";
            const message = err instanceof Error ? err.message : String(err);
            await emitDurable(threadId, state, "session.error", {
              code,
              message,
              input_id: msg.inputId,
            });
            outcome = { stopReason: "error" };
          }
        } finally {
          rejectAllPendingAsks(state, "Turn ended.");
          for (const sub of state.subscribers) sub.coalescer.flush();
          state.abortController = null;
          state.currentTurnId = null;
        }

        if (!state.deleted) {
          await emitDurable(threadId, state, "turn.terminal", {
            turn_id: turnId,
            stop_reason: outcome.stopReason,
            ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
          }).catch(() => undefined);
          await emitDurable(threadId, state, "session.status", {
            status: "idle",
            stop_reason: outcome.stopReason,
            ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
          }).catch(() => undefined);
        }

        turnCompletionWaiters.get(msg.inputId)?.resolve(outcome);
        turnCompletionWaiters.delete(msg.inputId);

        if (state.deleted) break;
        current = state.queue.shift();
      }
      state.running = false;
      state.drainPromise = null;
    })().catch(() => {
      state.running = false;
      state.drainPromise = null;
    });
    state.drainPromise = run;
  };

  const runtime: ThreadRuntime = {
    backend,
    store,
    capabilities: backend.capabilities,
    models: backend.models ?? [],

    async createThread(input: CreateThreadInput = {}): Promise<ThreadRecord> {
      const record = await store.createThread({
        ...input,
        backend: input.backend ?? backend.name,
      });
      await ensureActive(record.id);
      return record;
    },

    getThread(threadId: string) {
      return store.getThread(threadId);
    },

    listThreads() {
      return store.listThreads();
    },

    async deleteThread(threadId: string) {
      const state = threads.get(threadId);
      if (state) {
        // Fence off new admissions immediately before aborting & waiting for drain to settle.
        state.deleted = true;
      }
      await runtime.forceStop(threadId).catch(() => undefined);
      if (state?.drainPromise) {
        await Promise.race([
          state.drainPromise.catch(() => undefined),
          new Promise<void>((r) => setTimeout(r, 1500)),
        ]);
      }
      if (state) {
        for (const sub of state.subscribers) sub.coalescer.dispose();
        state.subscribers.clear();
        threads.delete(threadId);
      }
      await backend.closeThread?.(threadId);
      await store.deleteThread(threadId);
    },

    getSnapshotWindow(threadId: string, opts?: { readonly tail?: number }) {
      return store.getSnapshotWindow(threadId, opts);
    },

    getHistoryPage(threadId: string, opts: { readonly beforeSeq: number; readonly limit?: number }) {
      return store.getHistoryPage(threadId, opts);
    },

    getEventsAfter(threadId: string, afterSeq: number) {
      return store.getEventsAfter(threadId, afterSeq);
    },

    getQueue(threadId: string): ReadonlyArray<QueuedMessage> {
      return [...(threads.get(threadId)?.queue ?? [])];
    },

    async send(threadId: string, text: string, opts: SendMessageOptions = {}): Promise<SendMessageReceipt> {
      const trimmed = text.trim();
      if (!trimmed) throw new CavemanError("input_invalid", "Message text cannot be empty.");
      const existingState = threads.get(threadId);
      if (existingState?.deleted) throw new CavemanError("thread_not_found", `Thread not found: ${threadId}`);
      const thread = await store.getThread(threadId);
      if (!thread) throw new CavemanError("thread_not_found", `Thread not found: ${threadId}`);
      const state = await ensureActive(threadId);
      if (state.deleted) throw new CavemanError("thread_not_found", `Thread not found: ${threadId}`);
      const inputId = `in_${randomUUID().slice(0, 12)}`;
      const mode = opts.mode ?? "follow_up";
      const item: QueuedMessage = {
        inputId,
        text: trimmed,
        mode,
        ...(opts.model === undefined ? {} : { model: opts.model }),
        ...(opts.interactionMode === undefined ? {} : { interactionMode: opts.interactionMode }),
        createdAt: new Date().toISOString(),
      };
      const queued = state.running;
      state.queue.push(item);
      if (queued) {
        await emitDurable(threadId, state, "turn.queued", {
          input_id: inputId,
          text: trimmed,
          mode,
        });
      }
      drainQueue(threadId, state);
      return { inputId, queued, mode };
    },

    async sendAndWait(threadId: string, text: string, opts: SendMessageOptions = {}): Promise<BackendTurnOutcome> {
      const receipt = await runtime.send(threadId, text, opts);
      return new Promise<BackendTurnOutcome>((resolve, reject) => {
        turnCompletionWaiters.set(receipt.inputId, { resolve, reject });
      });
    },

    editQueued(threadId: string, inputId: string, text: string): boolean {
      const state = threads.get(threadId);
      if (!state) return false;
      const idx = state.queue.findIndex((q) => q.inputId === inputId);
      if (idx === -1) return false;
      state.queue[idx] = { ...state.queue[idx]!, text: text.trim() };
      return true;
    },

    removeQueued(threadId: string, inputId: string): boolean {
      const state = threads.get(threadId);
      if (!state) return false;
      const idx = state.queue.findIndex((q) => q.inputId === inputId);
      if (idx === -1) return false;
      state.queue.splice(idx, 1);
      turnCompletionWaiters.get(inputId)?.reject(new CavemanError("interrupted", "Queued message removed."));
      turnCompletionWaiters.delete(inputId);
      return true;
    },

    async interrupt(threadId: string): Promise<void> {
      const state = threads.get(threadId);
      if (!state || !state.running) return;
      rejectAllPendingAsks(state, "Interrupted by user.");
      state.abortController?.abort();
    },

    async forceStop(threadId: string): Promise<void> {
      const state = threads.get(threadId);
      if (!state) return;
      // Drop queued messages and reject their waiters cleanly.
      const dropped = state.queue.splice(0, state.queue.length);
      for (const item of dropped) {
        turnCompletionWaiters.get(item.inputId)?.reject(new CavemanError("interrupted", "Force stopped."));
        turnCompletionWaiters.delete(item.inputId);
      }
      rejectAllPendingAsks(state, "Force stopped by user.");
      state.abortController?.abort();
      // Abort active work WITHOUT disposing retained worktrees/checkpoints (reserved for deleteThread/close).
      await backend.abortThread?.(threadId);
    },

    resolveApproval(threadId: string, askId: string, decision: "allow" | "deny", message?: string): boolean {
      const state = threads.get(threadId);
      const pending = state?.pendingAsks.get(askId);
      if (!state || !pending || pending.kind !== "approval") return false;
      state.pendingAsks.delete(askId);
      pending.resolve({ decision, ...(message === undefined ? {} : { message }) });
      return true;
    },

    answerQuestion(
      threadId: string,
      askId: string,
      answer: { readonly text: string; readonly answers?: Readonly<Record<string, string | ReadonlyArray<string>>> },
    ): boolean {
      const state = threads.get(threadId);
      const pending = state?.pendingAsks.get(askId);
      if (!state || !pending || pending.kind !== "question") return false;
      state.pendingAsks.delete(askId);
      pending.resolve({ text: answer.text, answers: answer.answers ?? {} });
      return true;
    },

    async decidePlan(
      threadId: string,
      planId: string,
      decision: "approve" | "revise" | "reject",
      feedback?: string,
    ): Promise<boolean> {
      const thread = await store.getThread(threadId);
      if (!thread) return false;
      const state = await ensureActive(threadId);
      const nextStatus =
        decision === "approve" ? "implementing" : decision === "revise" ? "revising" : "rejected";
      await emitDurable(threadId, state, "plan.proposed", {
        plan_id: planId,
        plan: feedback ?? "",
        status: nextStatus,
      });
      if (decision === "approve") {
        await store.updateThread(threadId, { interactionMode: "default" });
        await runtime.send(threadId, feedback?.trim() || "Plan approved. Proceed with implementation.", {
          interactionMode: "default",
        });
      } else if (decision === "revise" && feedback?.trim()) {
        await runtime.send(threadId, `Revise the plan with this feedback: ${feedback.trim()}`, {
          interactionMode: "plan",
        });
      }
      return true;
    },

    async createCheckpoint(threadId: string, label?: string) {
      if (!backend.createCheckpoint) return undefined;
      const ckpt = await backend.createCheckpoint(threadId, label);
      if (!ckpt) return undefined;
      const state = await ensureActive(threadId);
      await emitDurable(threadId, state, "checkpoint.created", {
        checkpoint_id: ckpt.id,
        ref: ckpt.ref,
        ...(ckpt.label === undefined ? {} : { label: ckpt.label }),
      });
      return ckpt;
    },

    async rollback(threadId: string, checkpointId: string): Promise<void> {
      if (!backend.rollback) {
        throw new CavemanError("unsupported", `Backend "${backend.name}" does not support rollback.`);
      }
      await backend.rollback(threadId, checkpointId);
      const state = await ensureActive(threadId);
      await emitDurable(threadId, state, "thread.rolled_back", {
        checkpoint_id: checkpointId,
      });
    },

    async fork(
      threadId: string,
      opts?: { readonly id?: string; readonly upToSeq?: number; readonly title?: string },
    ): Promise<ThreadRecord> {
      const forked = await store.forkThread(threadId, opts);
      await ensureActive(forked.id);
      return forked;
    },

    subscribe(
      threadId: string,
      listener: (event: LiveSessionEvent) => void,
      opts?: { readonly coalesceMs?: number },
    ): () => void {
      let state = threads.get(threadId);
      if (!state) {
        state = {
          initialized: false,
          deleted: false,
          running: false,
          seq: 0,
          deltaSeq: 0,
          currentTurnId: null,
          abortController: null,
          queue: [],
          pendingAsks: new Map(),
          subscribers: new Set(),
          drainPromise: null,
        };
        threads.set(threadId, state);
      }
      const coalescer = new LiveEventCoalescer({
        windowMs: opts?.coalesceMs ?? defaultCoalesceMs,
        onEmit: listener,
      });
      const entry = { coalescer, listener };
      state.subscribers.add(entry);
      return () => {
        coalescer.dispose();
        state!.subscribers.delete(entry);
      };
    },

    async close(): Promise<void> {
      for (const id of [...threads.keys()]) {
        await runtime.forceStop(id).catch(() => undefined);
      }
      for (const state of threads.values()) {
        for (const sub of state.subscribers) sub.coalescer.dispose();
        state.subscribers.clear();
      }
      threads.clear();
      await backend.close?.();
    },
  };

  return runtime;
}

// ---------------------------------------------------------------------------
// Built-in Backend 1: In-Process Harness Backend (Local / Worktree / Sandbox)
// ---------------------------------------------------------------------------

export interface InProcessBackendOptions {
  readonly agent?: AgentDefinition;
  /** Default model string (`"provider/model"`) or custom `HarnessModel`. */
  readonly model?: string | HarnessModel;
  /** Optional Pareto-Frontier auto-router used when a thread has no fixed model or uses `"auto"`. */
  readonly router?: ParetoRouter;
  /** Required when passing a custom `HarnessModel` object. */
  readonly stream?: HarnessStreamFn;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly loadout?: "general" | "code" | "claude" | "gpt";
  /** Environment factory per thread (defaults to `new LocalEnv({ cwd: process.cwd() })`). */
  readonly env?: (thread: ThreadRecord) => ExecEnv | Promise<ExecEnv>;
  readonly cwd?: string;
  readonly gate?: GateConfig;
  readonly gateProvider?: GateProvider;
  /** Enable automatic git checkpointing before each turn when `env` is a `WorktreeEnv` (default `true`). */
  readonly autoCheckpoint?: boolean;
  readonly models?: ReadonlyArray<ModelDescriptor>;
}

function isWorktreeEnv(env: ExecEnv): env is WorktreeEnv {
  return (
    typeof (env as Partial<WorktreeEnv>).createCheckpoint === "function" &&
    typeof (env as Partial<WorktreeEnv>).rollback === "function"
  );
}

/**
 * Built-in host-agnostic in-process backend powered by `@caveman-ai/harness`:
 * supports LocalEnv, WorktreeEnv (with automatic checkpoints & rollback),
 * DockerEnv, SandboxEnv, live streaming deltas, planning/question/subagent tools,
 * and Pareto-Frontier model routing.
 */
export function createInProcessBackend(options: InProcessBackendOptions): ThreadBackend {
  interface LiveEntry {
    session: HarnessSession;
    env: ExecEnv;
    modelKey: string;
    provider: string;
    loadoutName: string;
    turnCount: number;
    activeCtx: BackendTurnContext | null;
  }

  const sessions = new Map<string, LiveEntry>();

  const resolveModelAndStream = (spec: string | HarnessModel): { model: HarnessModel; stream: HarnessStreamFn; modelKey: string; provider: string } => {
    if (typeof spec !== "string") {
      if (!options.stream) {
        throw new CavemanError("stream_required", "createInProcessBackend requires `stream` when `model` is a HarnessModel object.");
      }
      const provider = String((spec as any).provider ?? "custom");
      const id = String((spec as any).id ?? "custom");
      return { model: spec, stream: options.stream, modelKey: `${provider}/${id}`, provider };
    }
    const resolved = resolveHarnessModel(spec, {
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    });
    const provider = String((resolved.model as any).provider ?? spec.split("/")[0] ?? "unknown");
    return { model: resolved.model, stream: options.stream ?? resolved.stream, modelKey: spec, provider };
  };

  const selectLoadout = (model: HarnessModel) => {
    const presets = appLoadouts();
    if (options.loadout === "claude") return presets.claude;
    if (options.loadout === "gpt") return presets.gpt;
    if (options.loadout === "code") return presets.code;
    if (options.loadout === "general") return presets.general;
    // Match documented AgentDefinition default: when an agent definition omits `computer` or sets `"none"`,
    // run tool-only (`general`) without shell/file computer access.
    if (options.agent !== undefined) {
      return options.agent.computer && options.agent.computer !== "none"
        ? appLoadoutFor(model)
        : presets.general;
    }
    return appLoadoutFor(model);
  };

  const buildSession = (params: {
    entry: LiveEntry;
    env: ExecEnv;
    model: HarnessModel;
    stream: HarnessStreamFn;
    loadout: ReturnType<typeof selectLoadout>;
    initialMessages?: readonly unknown[];
  }): HarnessSession => {
    const disallowed = new Set(options.agent?.disallowedTools ?? []);
    const customTools = (options.agent?.tools ?? [])
      .filter((t): t is Exclude<typeof t, string> => typeof t !== "string")
      .filter((t) => !disallowed.has(t.name));

    const tools = customTools.map((t) => ({
      name: t.name,
      label: t.name,
      description: t.description,
      parameters: t.inputSchema as any,
      execute: async (_id: string, p: any) => {
        const res = await t.call(p);
        return { content: [{ type: "text" as const, text: res.content }], details: { isError: res.isError } };
      },
    }));

    const toolGateRules: GateRule[] = customTools
      .filter((t) => t.gate !== undefined)
      .map((t) => ({
        tool: t.name,
        ...(t.gate!.action === undefined ? {} : { action: t.gate!.action }),
        ...(t.gate!.risk === undefined ? {} : { risk: t.gate!.risk }),
        ...(t.gate!.summary === undefined
          ? {}
          : {
              summary:
                typeof t.gate!.summary === "function"
                  ? (call) => (t.gate!.summary as (input: unknown) => string)(call.args)
                  : t.gate!.summary,
            }),
        ...(t.gate!.when === undefined ? {} : { when: (call) => t.gate!.when!(call.args) }),
      }));

    const baseGate = options.agent?.gate;
    const overrideGate = options.gate;
    const mergedRules = [...toolGateRules, ...(baseGate?.rules ?? []), ...(overrideGate?.rules ?? [])];
    const mergedProvider = options.gateProvider ?? overrideGate?.provider ?? baseGate?.provider;
    const requireAll = overrideGate?.requireAll ?? baseGate?.requireAll ?? false;
    const gate: GateConfig | undefined =
      mergedRules.length > 0 || requireAll || mergedProvider !== undefined
        ? {
            ...(baseGate ?? {}),
            ...(overrideGate ?? {}),
            ...(mergedProvider === undefined ? {} : { provider: mergedProvider }),
            rules: mergedRules,
            requireAll,
          }
        : undefined;

    const declaredToolNames = new Set(tools.map((t) => t.name));
    const seedMessages =
      params.initialMessages && params.initialMessages.length > 0
        ? portableMessages(params.initialMessages, declaredToolNames)
        : undefined;

    const { entry } = params;
    return new HarnessSession({
      env: params.env,
      loadout: params.loadout,
      model: params.model,
      stream: params.stream,
      instructions: options.agent?.instructions,
      tools,
      ...(seedMessages === undefined ? {} : { messages: seedMessages }),
      ...(gate === undefined ? {} : { gate }),
      ...(disallowed.size === 0
        ? {}
        : {
            hooks: {
              beforeCall: async (call) => {
                if (disallowed.has(call.name)) {
                  return `Tool "${call.name}" is disallowed by agent policy.`;
                }
                return undefined;
              },
            },
          }),
      planning: {
        onPlanUpdated: async (update) => {
          await entry.activeCtx?.emitDurable("plan.updated", {
            ...(update.explanation === undefined ? {} : { explanation: update.explanation }),
            steps: update.plan as ReadonlyArray<PlanStep>,
            turn_id: entry.activeCtx.turnId,
          });
        },
        onPlanProposed: async (proposal) => {
          await entry.activeCtx?.proposePlan({
            ...(proposal.title === undefined ? {} : { title: proposal.title }),
            plan: proposal.planMarkdown,
          });
        },
        askUserQuestion: async (questions) => {
          const ctx = entry.activeCtx;
          if (!ctx) return [];
          const structured: StructuredQuestion[] = questions.map((q) => ({
            id: q.id,
            ...(q.header === undefined ? {} : { header: q.header }),
            question: q.question,
            ...(q.options === undefined ? {} : { options: q.options }),
            ...(q.multiSelect === undefined ? {} : { multi_select: q.multiSelect }),
          }));
          const first = structured[0];
          const res = await ctx.requestQuestion({
            question: first?.question ?? "Please answer the pending questions.",
            ...(first?.options === undefined ? {} : { options: first.options.map((o) => o.label) }),
            questions: structured,
          });
          return questions.map((q) => {
            const val = res.answers[q.id];
            if (Array.isArray(val)) return { questionId: q.id, selectedOptions: [...val] };
            if (typeof val === "string") return { questionId: q.id, selectedOptions: [val], freeText: val };
            return { questionId: q.id, freeText: res.text };
          });
        },
        runSubagent: async (req) => {
          const ctx = entry.activeCtx;
          if (!ctx) {
            return { status: "failed", summary: "Subagent delegation unavailable outside an active turn." };
          }
          try {
            const res = await ctx.spawnSubagent({
              title: req.title,
              task: req.prompt,
            });
            return { subagentThreadId: res.threadId, status: "completed", summary: res.output };
          } catch (err) {
            return { status: "failed", summary: err instanceof Error ? err.message : String(err) };
          }
        },
      },
    });
  };

  const getOrCreateEntry = async (
    thread: ThreadRecord,
    modelSpec: string | HarnessModel,
    priorMessages: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>,
  ): Promise<LiveEntry> => {
    const { model, stream, modelKey, provider } = resolveModelAndStream(modelSpec);
    const loadout = selectLoadout(model);
    const loadoutName = String((loadout as any).name ?? "default");
    const existing = sessions.get(thread.id);

    if (existing) {
      if (existing.modelKey === modelKey) return existing;
      if (existing.provider === provider && existing.loadoutName === loadoutName) {
        // Same provider & tool surface: switch model in place preserving full prompt-cache conversation state.
        existing.session.setModel(model);
        existing.modelKey = modelKey;
        return existing;
      }
      // Cross-provider or loadout switch: rebuild HarnessSession preserving portableMessages and keeping the SAME env!
      existing.session.pauseKeepAlive();
      const carried = existing.session.messages;
      existing.session = buildSession({
        entry: existing,
        env: existing.env,
        model,
        stream,
        loadout,
        initialMessages: carried,
      });
      existing.modelKey = modelKey;
      existing.provider = provider;
      existing.loadoutName = loadoutName;
      return existing;
    }

    const env = options.env
      ? await options.env(thread)
      : new LocalEnv({ cwd: options.cwd ?? process.cwd() });

    const entry: LiveEntry = {
      session: null as unknown as HarnessSession,
      env,
      modelKey,
      provider,
      loadoutName,
      turnCount: 0,
      activeCtx: null,
    };

    // Hydrate conversation history for forked or restarted threads from durable ThreadStore turns.
    const initialMessages =
      priorMessages.length > 0
        ? priorMessages.map((m) =>
            m.role === "user"
              ? { role: "user", content: [{ type: "text", text: m.text }], timestamp: Date.now() }
              : {
                  role: "assistant",
                  content: [{ type: "text", text: m.text }],
                  stopReason: "stop",
                  timestamp: Date.now(),
                },
          )
        : undefined;

    entry.session = buildSession({ entry, env, model, stream, loadout, initialMessages });
    sessions.set(thread.id, entry);
    return entry;
  };

  return {
    name: "in-process",
    capabilities: {
      streaming_deltas: true,
      streaming_tool_output: true,
      plan_mode: true,
      structured_plans: true,
      structured_questions: true,
      subagents: true,
      steering: true,
      checkpoints: true,
      cloud_hosted: false,
    },
    ...(options.models === undefined ? {} : { models: options.models }),

    async runTurn(ctx: BackendTurnContext): Promise<BackendTurnOutcome> {
      let chosenModelSpec: string | HarnessModel | undefined = ctx.model ?? options.model;
      if ((!chosenModelSpec || chosenModelSpec === "auto") && options.router) {
        const decision = await options.router.route({
          threadId: ctx.thread.id,
          prompt: ctx.text,
          interactionMode: ctx.interactionMode,
        });
        chosenModelSpec = decision.model;
      }
      if (!chosenModelSpec) {
        throw new CavemanError("model_missing", "No model or ParetoRouter configured on createInProcessBackend.");
      }

      const entry = await getOrCreateEntry(ctx.thread, chosenModelSpec, ctx.priorMessages);
      entry.activeCtx = ctx;
      entry.turnCount += 1;

      // Capture pre-turn git checkpoint automatically when backed by WorktreeEnv.
      if ((options.autoCheckpoint ?? true) && isWorktreeEnv(entry.env)) {
        const ckpt = await entry.env.createCheckpoint(`turn-${entry.turnCount}`).catch(() => undefined);
        if (ckpt) {
          await ctx.emitDurable("checkpoint.created", {
            checkpoint_id: ckpt.id,
            turn_id: ctx.turnId,
            ref: ckpt.ref,
            ...(ckpt.label === undefined ? {} : { label: ckpt.label }),
          });
        }
      }

      const pendingDurable: Promise<void>[] = [];
      const enqueueDurable = (type: SessionEvent["type"], data: unknown) => {
        pendingDurable.push((ctx.emitDurable as (t: SessionEvent["type"], d: unknown) => Promise<void>)(type, data));
      };

      try {
        const outcome = await entry.session.runTurn(ctx.text, {
          signal: ctx.signal,
          steering: () => ctx.drainSteers().map((s) => s.text),
          interactionMode: ctx.interactionMode,
          ...(ctx.developerContext === undefined ? {} : { developerContext: ctx.developerContext }),
          ...(ctx.systemContext === undefined ? {} : { systemContext: ctx.systemContext }),
          onEvent: (ev: HarnessSessionEvent) => {
            if (ev.type === "gate_requested") {
              enqueueDurable("gate.requested", {
                gate_id: ev.request.gateId,
                tool: ev.request.tool,
                action: ev.request.action,
                risk: ev.request.risk,
                summary: ev.request.summary,
                input: ev.request.input,
              });
              return;
            }
            if (ev.type === "gate_decided") {
              enqueueDurable("gate.decided", {
                gate_id: ev.decision.gateId,
                tool: ev.request.tool,
                status: ev.decision.status,
                ...(ev.decision.reason === undefined ? {} : { reason: ev.decision.reason }),
                ...(ev.decision.decidedBy === undefined ? {} : { decided_by: ev.decision.decidedBy }),
              });
              return;
            }
            if (ev.type !== "pi") return;
            const pe = ev.event;
            if (pe.type === "message_update") {
              const ae = (pe as any).assistantMessageEvent;
              if (ae?.type === "text_delta" && typeof ae.delta === "string" && ae.delta.length > 0) {
                ctx.emitDelta("agent.message.delta", { delta: ae.delta, turn_id: ctx.turnId });
              } else if (ae?.type === "thinking_delta" && typeof ae.delta === "string" && ae.delta.length > 0) {
                ctx.emitDelta("agent.thinking.delta", { delta: ae.delta, turn_id: ctx.turnId });
              }
            } else if (pe.type === "tool_execution_start") {
              enqueueDurable("agent.tool_use", {
                id: String(pe.toolCallId ?? ""),
                name: String(pe.toolName ?? ""),
                input: pe.args,
                turn_id: ctx.turnId,
              });
            } else if (pe.type === "tool_execution_update") {
              const delta = (pe.partialResult as any)?.details?.delta;
              if (typeof delta === "string" && delta.length > 0) {
                ctx.emitDelta("agent.tool_output.delta", {
                  tool_use_id: String(pe.toolCallId ?? ""),
                  delta,
                  stream: "combined",
                });
              }
            } else if (pe.type === "tool_execution_end") {
              enqueueDurable("agent.tool_result", {
                tool_use_id: String(pe.toolCallId ?? ""),
                is_error: Boolean(pe.isError),
                output: pe.result,
                turn_id: ctx.turnId,
              });
            } else if (pe.type === "message_end" && (pe.message as any)?.role === "assistant") {
              const blocks = Array.isArray((pe.message as any).content) ? (pe.message as any).content : [];
              const thinking = blocks
                .filter((b: any) => b?.type === "thinking" && typeof b.thinking === "string")
                .map((b: any) => b.thinking)
                .join("\n")
                .trim();
              if (thinking) {
                enqueueDurable("agent.thinking", { text: thinking, turn_id: ctx.turnId });
              }
              const text = blocks
                .filter((b: any) => b?.type === "text" && typeof b.text === "string")
                .map((b: any) => b.text)
                .join("")
                .trim();
              if (text) {
                enqueueDurable("agent.message", { text, turn_id: ctx.turnId });
              }
            }
          },
        });

        await Promise.all(pendingDurable);

        const usage: Usage = {
          input_tokens: outcome.usage.input,
          output_tokens: outcome.usage.output,
          cache_read_tokens: outcome.usage.cacheRead,
          cost_usd: outcome.usage.costUsd ?? 0,
        };
        await ctx.emitDurable("session.usage", usage);

        const stopReason: StopReason = ctx.signal.aborted
          ? "interrupted"
          : outcome.stopReason === "error"
            ? "error"
            : "end_turn";

        return { stopReason, text: outcome.finalText, usage };
      } finally {
        entry.activeCtx = null;
      }
    },

    async createCheckpoint(threadId: string, label?: string) {
      const entry = sessions.get(threadId);
      if (!entry || !isWorktreeEnv(entry.env)) return undefined;
      const ckpt = await entry.env.createCheckpoint(label);
      return { id: ckpt.id, ref: ckpt.ref, ...(ckpt.label === undefined ? {} : { label: ckpt.label }) };
    },

    async rollback(threadId: string, checkpointId: string) {
      const entry = sessions.get(threadId);
      if (!entry || !isWorktreeEnv(entry.env)) {
        throw new CavemanError("unsupported", "Rollback requires a WorktreeEnv-backed thread.");
      }
      await entry.env.rollback(checkpointId);
    },

    async abortThread(threadId: string) {
      // Pause keepalive without closing the env so uncommitted edits & WorktreeEnv checkpoints remain intact.
      const entry = sessions.get(threadId);
      entry?.session.pauseKeepAlive();
    },

    async closeThread(threadId: string) {
      const entry = sessions.get(threadId);
      if (!entry) return;
      sessions.delete(threadId);
      await entry.session.close().catch(() => undefined);
    },

    async close() {
      const all = [...sessions.keys()];
      for (const id of all) {
        const entry = sessions.get(id);
        sessions.delete(id);
        await entry?.session.close().catch(() => undefined);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Built-in Backend 2: Caveman Cloud Backend (Agents API / Cloud Computers / Pool)
// ---------------------------------------------------------------------------

export interface CloudBackendOptions {
  /** Caveman Cloud API key (`code:run` scope). */
  readonly apiKey: string;
  /** Cloud API origin (default `https://api.caveman.so`). */
  readonly cloudUrl?: string;
  /** Published agent ref (`name` or `agt_...`) or inline `AgentDefinition`. */
  readonly agent?: string | AgentDefinition;
  /** Repository slug (`owner/name`) for Cloud sessions. */
  readonly repo: string;
  readonly baseBranch?: string;
  readonly model?: string;
  readonly budgetUsd?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly models?: ReadonlyArray<ModelDescriptor>;
}

/**
 * Built-in Caveman Cloud backend: connects `ThreadRuntime` directly to Caveman Cloud's
 * Agents API (`@caveman-ai/sdk/agents`) so the exact same `createAgentServer` and
 * `useThread()` frontend drive hosted Cloud sessions seamlessly.
 */
export function createCloudBackend(options: CloudBackendOptions): ThreadBackend {
  const client = new Agents({
    controlURL: options.cloudUrl ?? "https://api.caveman.so",
    apiKey: options.apiKey,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });

  interface CloudThreadHandle {
    transport: Transport;
    iterator: AsyncIterator<SessionEvent>;
    lastUsage: Usage;
  }

  const handles = new Map<string, CloudThreadHandle>();

  const startHandle = async (thread: ThreadRecord, firstTask: string, model?: string): Promise<CloudThreadHandle> => {
    const agent =
      options.agent === undefined
        ? undefined
        : typeof options.agent === "string"
          ? { ref: options.agent }
          : { name: options.agent.name ?? "agent", file: agentFileText(options.agent) };
    const transport = await startCloud(client, {
      agent,
      repo: options.repo,
      task: firstTask,
      ...(options.baseBranch === undefined ? {} : { baseBranch: options.baseBranch }),
      ...(model ?? options.model ? { model: model ?? options.model } : {}),
      ...(options.budgetUsd === undefined ? {} : { budgetUsd: options.budgetUsd }),
      ...(thread.metadata === undefined ? {} : { metadata: thread.metadata }),
    });
    const handle: CloudThreadHandle = {
      transport,
      iterator: transport.events[Symbol.asyncIterator](),
      lastUsage: ZERO_USAGE,
    };
    handles.set(thread.id, handle);
    return handle;
  };

  const inlineTools = new Map(
    (typeof options.agent === "object" && options.agent !== null ? options.agent.tools ?? [] : [])
      .filter((t): t is Exclude<typeof t, string> => typeof t !== "string")
      .map((t) => [t.name, t] as const),
  );

  const formatForkContext = (prior: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>, nextTask: string): string => {
    if (prior.length === 0) return nextTask;
    const excerpt = prior
      .slice(-16)
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text.slice(0, 1200)}`)
      .join("\n\n");
    return `Prior conversation context (forked thread):\n${excerpt}\n\n---\nCurrent request:\n${nextTask}`;
  };

  return {
    name: "caveman-cloud",
    capabilities: {
      streaming_deltas: true,
      streaming_tool_output: true,
      plan_mode: true,
      structured_plans: true,
      structured_questions: true,
      subagents: true,
      steering: true,
      checkpoints: false,
      cloud_hosted: true,
    },
    ...(options.models === undefined ? {} : { models: options.models }),

    async runTurn(ctx: BackendTurnContext): Promise<BackendTurnOutcome> {
      let handle = handles.get(ctx.thread.id);
      let expectedMailId: string | undefined;
      let mailAccepted = false;

      if (!handle) {
        const firstTask = formatForkContext(ctx.priorMessages, ctx.text);
        handle = await startHandle(ctx.thread, firstTask, ctx.model);
        mailAccepted = true;
      } else {
        expectedMailId = await handle.transport.message(ctx.text);
      }

      const onAbort = () => {
        void handle!.transport.send({ type: "user.interrupt" }).catch(() => undefined);
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      let lastMessage = "";
      let stopReason: StopReason = "end_turn";

      try {
        for (;;) {
          const next = await handle.iterator.next();
          if (next.done) {
            handles.delete(ctx.thread.id);
            break;
          }
          const ev = next.value;
          if (isEphemeralEvent(ev)) continue;

          if (ev.type === "user.message" && expectedMailId && ev.data.input_id === expectedMailId) {
            mailAccepted = true;
          } else if (ev.type === "session.error" && expectedMailId && ev.data.input_id === expectedMailId) {
            // Cloud explicitly refused this follow-up message (no turn started): unblock immediately.
            await ctx.emitDurable("session.error", ev.data);
            return { stopReason: "error", usage: handle.lastUsage };
          }

          if (ev.type === "agent.message") {
            lastMessage = ev.data.text;
          } else if (ev.type === "session.usage") {
            handle.lastUsage = ev.data;
          } else if (ev.type === "requires_action") {
            const ask = ev.data;
            if (ask.kind === "tool") {
              if (ask.truncated) {
                await handle.transport.send({
                  type: "user.tool_result",
                  ask_id: ask.ask_id,
                  content: `Tool "${ask.name}" input was truncated on the wire and could not be executed.`,
                  is_error: true,
                });
                continue;
              }
              const handler = inlineTools.get(ask.name);
              if (!handler) {
                await handle.transport.send({
                  type: "user.tool_result",
                  ask_id: ask.ask_id,
                  content: `No local handler registered for custom tool "${ask.name}".`,
                  is_error: true,
                });
                continue;
              }
              try {
                const res = await handler.call(ask.input);
                await handle.transport.send({
                  type: "user.tool_result",
                  ask_id: ask.ask_id,
                  content: res.content,
                  is_error: Boolean(res.isError),
                });
              } catch (err) {
                await handle.transport.send({
                  type: "user.tool_result",
                  ask_id: ask.ask_id,
                  content: err instanceof Error ? err.message : String(err),
                  is_error: true,
                });
              }
              continue;
            }
            if (ask.kind === "approval") {
              const decision = await ctx.requestApproval({
                ...(ask.question === undefined ? {} : { question: ask.question }),
                ...(ask.name === undefined ? {} : { name: ask.name }),
                ...(ask.input === undefined ? {} : { input: ask.input }),
                ...(ask.options === undefined ? {} : { options: ask.options }),
              });
              await handle.transport.send({
                type: "user.approval",
                ask_id: ask.ask_id,
                decision: decision.decision,
                ...(decision.message === undefined ? {} : { message: decision.message }),
              });
              continue;
            }
            if (ask.kind === "question") {
              const ans = await ctx.requestQuestion({
                question: ask.question,
                ...(ask.options === undefined ? {} : { options: ask.options }),
                ...(ask.questions === undefined ? {} : { questions: ask.questions }),
              });
              await handle.transport.send({
                type: "user.answer",
                ask_id: ask.ask_id,
                text: ans.text,
                ...(Object.keys(ans.answers).length > 0 ? { answers: ans.answers } : {}),
              });
              continue;
            }
          }

          // Mirror Cloud durable event into local ThreadStore / subscribers (avoiding duplicate user.message/session.status).
          if (ev.type !== "user.message" && ev.type !== "session.status") {
            await ctx.emitDurable(ev.type, ev.data as any);
          }

          if (ev.type === "session.status" && (ev.data.status === "idle" || ev.data.status === "terminated")) {
            if (ev.data.status === "terminated") {
              handles.delete(ctx.thread.id);
              stopReason = ev.data.stop_reason ?? "end_turn";
              break;
            }
            // Only finish on `idle` once our follow-up mail was accepted (ignore stale idle from a prior turn).
            if (mailAccepted) {
              stopReason = ev.data.stop_reason ?? "end_turn";
              break;
            }
          }
        }
      } finally {
        ctx.signal.removeEventListener("abort", onAbort);
      }

      return { stopReason, text: lastMessage, usage: handle.lastUsage };
    },

    async abortThread(threadId: string) {
      const handle = handles.get(threadId);
      if (handle) {
        await handle.transport.send({ type: "user.interrupt" }).catch(() => undefined);
      }
    },

    async closeThread(threadId: string) {
      const handle = handles.get(threadId);
      if (!handle) return;
      handles.delete(threadId);
      handle.transport.kill();
      await handle.transport.close().catch(() => undefined);
    },

    async close() {
      for (const [id, handle] of handles) {
        handles.delete(id);
        handle.transport.kill();
        await handle.transport.close().catch(() => undefined);
      }
    },
  };
}
