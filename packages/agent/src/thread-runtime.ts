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
 *  - Subscribers see events in the order they were said: a delta never overtakes a durable event still being stored.
 *  - A turn parks on what only its caller can answer (an approval, a question, a caller-side tool). `run()` is one
 *    exchange with a thread: it ends when the turn ends or parks, and the next `run()` answers and follows on.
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
  type HarnessModel,
  type HarnessStreamFn,
  type HarnessTool,
  type ParetoRouter,
  type WorktreeEnv,
} from "@caveman-ai/harness";
import { Agents } from "@caveman-ai/sdk/agents";
import type { AgentDefinition } from "./agent.ts";
import { assertClientTools, clientToolsKey, sortedClientTools } from "./client-tools.ts";
import { publishedAgentOf, startCloud } from "./cloud.ts";
import { LiveEventCoalescer } from "./coalescer.ts";
import { addUsage, createHarnessEventTranslator, usageOfTurn, usageSince } from "./harness-events.ts";
import { inProcessSurface } from "./inprocess.ts";
import type { Transport } from "./session.ts";
import {
  MemoryThreadStore,
  unlessThreadExists,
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
  type Ask,
  type AskReply,
  type ClientTool,
  type EphemeralDeltaEvent,
  type HistoryMessage,
  type InteractionMode,
  type LiveSessionEvent,
  type ModelDescriptor,
  type PlanStep,
  type ProviderCapabilities,
  type QuestionAsk,
  type SessionEvent,
  type StopReason,
  type StructuredQuestion,
  type ToolAsk,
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
  /** Tools the caller runs, offered to the agent for the turn this message starts. */
  readonly clientTools?: ReadonlyArray<ClientTool>;
}

/** One exchange with a thread: a new message, answers to what the last run parked on, or both. */
export interface ThreadRunInput extends Omit<SendMessageOptions, "mode"> {
  readonly text?: string;
  /** Answers by `ask_id`. While a turn is parked, a run answers every open ask. */
  readonly replies?: ReadonlyArray<AskReply>;
  /**
   * The caller's own account of the conversation before `text`. When its user messages differ from the thread's (a
   * thread this runtime has not seen, or an earlier message edited), it replaces them. Omit it to trust the thread.
   */
  readonly history?: ReadonlyArray<HistoryMessage>;
  /** Aborting interrupts the turn. */
  readonly signal?: AbortSignal;
  readonly coalesceMs?: number;
}

export interface ThreadRunOutcome {
  /** `requires_action`: the turn is parked on `asks`, and another `run()` continues it. */
  readonly status: "completed" | "requires_action" | "interrupted" | "budget_reached" | "failed";
  readonly asks: ReadonlyArray<Ask>;
  /** The agent's last message in the run. */
  readonly text: string;
  /** The whole turn's usage, said by the run its turn ends in. */
  readonly usage?: Usage;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface ThreadRun {
  readonly threadId: string;
  /** The turn this run follows. */
  readonly turnId: string;
  /** Every event of the run, once. Leaving the loop early stops following; the turn goes on. */
  readonly events: AsyncIterable<LiveSessionEvent>;
  /** How the run ended. Rejects with `run_left` when the loop over `events` was left before that. */
  readonly outcome: Promise<ThreadRunOutcome>;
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
  readonly priorMessages: ReadonlyArray<HistoryMessage>;
  /** `priorMessages` replaced what the backend knew of this thread: start its conversation again from them. */
  readonly historyReplaced: boolean;
  /** Tools the caller runs. The backend offers them to its agent and calls `requestTool` when one is used. */
  readonly clientTools: ReadonlyArray<ClientTool>;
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
  /** Parks the running turn until the caller decides. Aborting `signal` withdraws the ask as denied. */
  readonly requestApproval: (
    ask: Omit<ApprovalAsk, "ask_id" | "kind">,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<{ readonly decision: "allow" | "deny"; readonly message?: string }>;
  /** Parks the running turn until the caller answers structured question(s). */
  readonly requestQuestion: (ask: Omit<QuestionAsk, "ask_id" | "kind">) => Promise<{
    readonly text: string;
    readonly answers: Readonly<Record<string, string | ReadonlyArray<string>>>;
  }>;
  /** Parks the running turn until the caller has run one of `clientTools`. */
  readonly requestTool: (ask: Omit<ToolAsk, "ask_id" | "kind">) => Promise<{ readonly content: string; readonly isError: boolean }>;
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

type NewAsk = Omit<ApprovalAsk, "ask_id"> | Omit<QuestionAsk, "ask_id"> | Omit<ToolAsk, "ask_id">;
type AskSource = "caller" | "expired" | "cancelled";

interface PendingAsk {
  readonly ask: Ask;
  readonly settle: (reply: AskReply | CavemanError, by: AskSource) => void;
}

type AskUpstream = (ask: NewAsk, signal?: AbortSignal) => Promise<AskReply>;

/** What the runtime itself says of a turn it queues. */
interface TurnOrigin {
  readonly historyReplaced?: boolean;
  /** A turn a subagent was given asks through the thread that gave it: its caller is the one listening. */
  readonly askUpstream?: AskUpstream;
}

interface QueuedTurn extends QueuedMessage, Pick<SendMessageOptions, "developerContext" | "systemContext" | "clientTools">, TurnOrigin {}

interface ActiveThreadState {
  initialized: boolean;
  deleted: boolean;
  running: boolean;
  seq: number;
  deltaSeq: number;
  currentTurnId: string | null;
  /** The last event before the running turn: what a run reads the turn from. */
  turnStartSeq: number;
  /** The last event a run of the current turn delivered; none when no run followed it, or it was seen to its end. */
  followedTo: number | null;
  /** A run is following this thread. */
  followed: boolean;
  abortController: AbortController | null;
  queue: QueuedTurn[];
  pendingAsks: Map<string, PendingAsk>;
  /** Where the running turn's asks go, when not to this thread's own caller. */
  askUpstream: AskUpstream | null;
  subscribers: Set<{ coalescer: LiveEventCoalescer; listener: (ev: LiveSessionEvent) => void }>;
  drainPromise: Promise<void> | null;
  /** Events on their way out, in order. */
  outbox: Promise<unknown>;
  outboxSize: number;
}

const newThreadState = (initialized: boolean, seq: number): ActiveThreadState => ({
  initialized,
  deleted: false,
  running: false,
  seq,
  deltaSeq: 0,
  currentTurnId: null,
  turnStartSeq: seq,
  followedTo: null,
  followed: false,
  abortController: null,
  queue: [],
  pendingAsks: new Map(),
  askUpstream: null,
  subscribers: new Set(),
  drainPromise: null,
  outbox: Promise.resolve(),
  outboxSize: 0,
});

const REPLY_TYPE = { approval: "user.approval", question: "user.answer", tool: "user.tool_result" } as const;

/** Answers by question id. They come from outside, so they are checked before a turn reads them. */
export const isAnswers = (value: unknown): value is NonNullable<Extract<AskReply, { type: "user.answer" }>["answers"]> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.values(value).every((answer) => typeof answer === "string" || (Array.isArray(answer) && answer.every((item) => typeof item === "string")));

const isReplyTo = (ask: Ask, reply: AskReply): boolean =>
  REPLY_TYPE[ask.kind] === reply.type && (reply.type !== "user.answer" || reply.answers === undefined || isAnswers(reply.answers));

/** The conversation a thread's events tell, from the last time its history was replaced. */
function historyOf(events: ReadonlyArray<SessionEvent>): Array<HistoryMessage> {
  let messages: Array<HistoryMessage> = [];
  for (const event of events) {
    if (event.type === "thread.history_replaced") messages = [...event.data.messages];
    else if (event.type === "user.message") messages.push({ role: "user", text: event.data.text });
    else if (event.type === "agent.message") messages.push({ role: "assistant", text: event.data.text });
  }
  return messages;
}

/** Whether two accounts of a conversation hold the same user messages. Replies may be split or trimmed differently. */
function sameConversation(a: ReadonlyArray<HistoryMessage>, b: ReadonlyArray<HistoryMessage>): boolean {
  const said = (messages: ReadonlyArray<HistoryMessage>) => messages.filter((m) => m.role === "user").map((m) => m.text.trim());
  const [left, right] = [said(a), said(b)];
  return left.length === right.length && left.every((text, i) => text === right[i]);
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
  /**
   * One exchange with a thread, created when it does not exist: sends `text`, answers `replies`, and follows the turn
   * until it ends or parks. One run follows a thread at a time (`thread_busy`), a parked turn takes a run only with an
   * answer to each of its asks (`asks_open`), and an answer to an ask that is gone runs nothing (`ask_not_open`).
   */
  run(threadId: string, input: ThreadRunInput): Promise<ThreadRun>;
  /** What the thread's turn is parked on. */
  getOpenAsks(threadId: string): ReadonlyArray<Ask>;
  /** Answers one open ask; false when it is not open or `reply` is not the kind it takes. */
  reply(threadId: string, reply: AskReply): boolean;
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
    state = newThreadState(true, snap?.newestSeq ?? 0);
    threads.set(threadId, state);
    return state;
  };

  const broadcast = (state: ActiveThreadState, event: LiveSessionEvent): void => {
    for (const sub of state.subscribers) {
      sub.coalescer.push(event);
    }
  };

  /** Runs `step` after every event already on its way out. */
  const enqueue = <T>(state: ActiveThreadState, step: () => T | Promise<T>): Promise<T> => {
    state.outboxSize += 1;
    const done = state.outbox.then(step).finally(() => {
      state.outboxSize -= 1;
    });
    state.outbox = done.catch(() => undefined);
    return done;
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
    return enqueue(state, async () => {
      try {
        await store.appendEvent(threadId, event);
      } catch {
        if (state.deleted) return undefined;
        throw new CavemanError("store_write_failed", `Failed to persist event ${type} for thread ${threadId}.`);
      }
      broadcast(state, event);
      return event;
    });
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
    if (state.outboxSize === 0) broadcast(state, event);
    else void enqueue(state, () => broadcast(state, event));
  };

  /** Parks the turn on `ask` until it is answered, withdrawn by `signal`, or the turn stops. */
  const park = (threadId: string, state: ActiveThreadState, ask: NewAsk, signal?: AbortSignal): Promise<AskReply> => {
    if (state.askUpstream) {
      // The asking call is one of the subagent's own, which the parent's caller never sees. The ask goes when the
      // subagent stops, too.
      const stops = [signal, state.abortController?.signal].filter((s) => s !== undefined);
      return state.askUpstream({ ...ask, tool_use_id: undefined }, AbortSignal.any(stops));
    }
    const askId = `ask_${randomUUID().slice(0, 12)}`;
    const full = { ask_id: askId, ...ask } as Ask;
    const withdrawn: AskReply = { type: "user.approval", ask_id: askId, decision: "deny", message: "Not answered in time." };
    if (signal?.aborted) return Promise.resolve(withdrawn);
    return new Promise<AskReply>((resolve, reject) => {
      const settle: PendingAsk["settle"] = (reply, by) => {
        if (!state.pendingAsks.delete(askId)) return;
        signal?.removeEventListener("abort", withdraw);
        void emitDurable(threadId, state, "action.resolved", { ask_id: askId, by }).catch(() => undefined);
        if (state.pendingAsks.size === 0 && by !== "cancelled") {
          void emitDurable(threadId, state, "session.status", { status: "running", stop_reason: null }).catch(() => undefined);
        }
        if (reply instanceof CavemanError) reject(reply);
        else resolve(reply);
      };
      const withdraw = () => settle(withdrawn, "expired");
      // Open before anyone can read of it: an answer may come the moment the ask is said.
      state.pendingAsks.set(askId, { ask: full, settle });
      signal?.addEventListener("abort", withdraw, { once: true });
      Promise.all([
        emitDurable(threadId, state, "requires_action", full),
        emitDurable(threadId, state, "session.status", { status: "requires_action", stop_reason: null }),
      ]).catch((failure) => {
        state.pendingAsks.delete(askId);
        reject(failure);
      });
    });
  };

  const rejectAllPendingAsks = (state: ActiveThreadState, reason: string): void => {
    for (const { ask, settle } of [...state.pendingAsks.values()]) {
      settle(
        ask.kind === "approval"
          ? { type: "user.approval", ask_id: ask.ask_id, decision: "deny", message: reason }
          : new CavemanError("interrupted", reason),
        "cancelled",
      );
    }
  };

  const drainQueue = (threadId: string, state: ActiveThreadState): void => {
    if (state.running) return;
    const next = state.queue.shift();
    if (!next) return;

    state.running = true;
    const run = (async () => {
      let current: QueuedTurn | undefined = next;
      while (current) {
        const msg = current;
        const turnId = `turn_${randomUUID().slice(0, 12)}`;
        state.currentTurnId = turnId;
        state.turnStartSeq = state.seq;
        state.followedTo = null;
        state.askUpstream = msg.askUpstream ?? null;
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
        const priorMessages = historyOf(priorSnap?.events ?? []);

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
            ...(msg.developerContext === undefined ? {} : { developerContext: msg.developerContext }),
            ...(msg.systemContext === undefined ? {} : { systemContext: msg.systemContext }),
            priorMessages,
            historyReplaced: msg.historyReplaced === true,
            clientTools: msg.clientTools ?? [],
            signal: abortController.signal,
            emitDurable: async (type, data) => {
              await emitDurable(threadId, state, type, data);
            },
            emitDelta: (type, data) => {
              emitDelta(state, type, data);
            },
            requestApproval: async (ask, options) => {
              const reply = await park(threadId, state, { kind: "approval", ...ask }, options?.signal);
              if (reply.type !== "user.approval") return { decision: "deny" };
              return { decision: reply.decision, ...(reply.message === undefined ? {} : { message: reply.message }) };
            },
            requestQuestion: async (ask) => {
              const reply = await park(threadId, state, { kind: "question", ...ask });
              return reply.type === "user.answer" ? { text: reply.text, answers: reply.answers ?? {} } : { text: "", answers: {} };
            },
            requestTool: async (ask) => {
              const reply = await park(threadId, state, { kind: "tool", ...ask });
              return reply.type === "user.tool_result"
                ? { content: reply.content, isError: reply.is_error }
                : { content: `No result for ${ask.name}.`, isError: true };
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
                ...(thread.metadata === undefined ? {} : { metadata: thread.metadata }),
                model: sub.model ?? effectiveModel,
                backend: backend.name,
              });
              await emitDurable(threadId, state, "agent.subagent", {
                workspace_id: null,
                thread_id: child.id,
                title: child.title,
                status: "running",
              });
              const stopChild = () => void runtime.interrupt(child.id);
              abortController.signal.addEventListener("abort", stopChild, { once: true });
              try {
                const receipt = await deliver(child.id, sub.task, {
                  ...(sub.model === undefined ? {} : { model: sub.model }),
                  askUpstream: (ask, signal) => park(threadId, state, ask, signal),
                });
                const res = await turnOf(receipt.inputId);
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
              } finally {
                abortController.signal.removeEventListener("abort", stopChild);
              }
            },
            drainSteers: () => {
              const steers: QueuedMessage[] = [];
              const remaining: QueuedTurn[] = [];
              for (const item of state.queue) {
                if (item.mode === "steer") {
                  steers.push(item);
                  // The turn takes it now: part of the conversation from here on.
                  void emitDurable(threadId, state, "user.message", { text: item.text, origin: "user", input_id: item.inputId }).catch(() => undefined);
                } else remaining.push(item);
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
        // A message for the turn that just ended, which it did not take, comes before the ones that waited for it.
        const steer = state.queue.findIndex((item) => item.mode === "steer");
        current = state.queue.splice(Math.max(0, steer), 1)[0];
      }
      state.running = false;
      state.drainPromise = null;
    })().catch(() => {
      state.running = false;
      state.drainPromise = null;
    });
    state.drainPromise = run;
  };

  /** Queues one message and starts the thread's turns when none is running. */
  const admit = async (
    threadId: string,
    state: ActiveThreadState,
    text: string,
    opts: SendMessageOptions & TurnOrigin,
  ): Promise<SendMessageReceipt> => {
    if (opts.clientTools !== undefined) assertClientTools(opts.clientTools);
    const inputId = `in_${randomUUID().slice(0, 12)}`;
    const mode = opts.mode ?? "follow_up";
    const queued = state.running;
    state.queue.push({
      inputId,
      text,
      mode,
      ...(opts.model === undefined ? {} : { model: opts.model }),
      ...(opts.interactionMode === undefined ? {} : { interactionMode: opts.interactionMode }),
      ...(opts.developerContext === undefined ? {} : { developerContext: opts.developerContext }),
      ...(opts.systemContext === undefined ? {} : { systemContext: opts.systemContext }),
      ...(opts.clientTools === undefined ? {} : { clientTools: opts.clientTools }),
      ...(opts.historyReplaced === true ? { historyReplaced: true } : {}),
      ...(opts.askUpstream === undefined ? {} : { askUpstream: opts.askUpstream }),
      createdAt: new Date().toISOString(),
    });
    if (queued) await emitDurable(threadId, state, "turn.queued", { input_id: inputId, text, mode });
    drainQueue(threadId, state);
    return { inputId, queued, mode };
  };

  const deliver = async (threadId: string, text: string, opts: SendMessageOptions & TurnOrigin): Promise<SendMessageReceipt> => {
    const trimmed = text.trim();
    if (!trimmed) throw new CavemanError("input_invalid", "Message text cannot be empty.");
    const existingState = threads.get(threadId);
    if (existingState?.deleted) throw new CavemanError("thread_not_found", `Thread not found: ${threadId}`);
    const thread = await store.getThread(threadId);
    if (!thread) throw new CavemanError("thread_not_found", `Thread not found: ${threadId}`);
    const state = await ensureActive(threadId);
    if (state.deleted) throw new CavemanError("thread_not_found", `Thread not found: ${threadId}`);
    return admit(threadId, state, trimmed, opts);
  };

  /** How the turn a message starts ends. */
  const turnOf = (inputId: string): Promise<BackendTurnOutcome> =>
    new Promise((resolve, reject) => void turnCompletionWaiters.set(inputId, { resolve, reject }));

  /** Follows the running turn (or the one `text` starts) from where the last run left it to its end or its next park. */
  const followRun = async (
    threadId: string,
    state: ActiveThreadState,
    input: ThreadRunInput,
    text: string | undefined,
    asks: ReadonlyArray<Ask>,
    unseen: boolean,
    historyReplaced: boolean,
  ): Promise<ThreadRun> => {
    // A new message after a turn that ended unseen starts its own turn: what the last one said stays in the thread.
    const continues = state.running || (unseen && text === undefined);
    const from = continues ? (state.followedTo ?? state.turnStartSeq) : state.seq;

    const ready: LiveSessionEvent[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let settle!: (outcome: ThreadRunOutcome) => void;
    let leave!: (left: CavemanError) => void;
    const outcome = new Promise<ThreadRunOutcome>((resolve, reject) => {
      settle = resolve;
      leave = reject;
    });
    outcome.catch(() => undefined);
    let turnKnown!: (turnId: string) => void;
    const turn = new Promise<string>((resolve) => (turnKnown = resolve));

    // What the turn waits on, read off its events: calls running, asks open, and this run's answers not yet taken.
    const openTools = new Set<string>();
    const openAsks = new Map<string, Ask>();
    const untaken = new Set(asks.map((ask) => ask.ask_id));
    let lastText = "";
    let usage: Usage | undefined;
    let error: ThreadRunOutcome["error"];
    let stopReason: StopReason | null = null;
    let last = from;
    /** This run's own message, sent into a turn that was under way. */
    let sent: string | undefined;

    const track = (event: SessionEvent): void => {
      if (event.type === "agent.tool_use") openTools.add(event.data.id);
      else if (event.type === "agent.tool_result") openTools.delete(event.data.tool_use_id);
      else if (event.type === "requires_action") openAsks.set(event.data.ask_id, event.data);
      else if (event.type === "action.resolved") {
        openAsks.delete(event.data.ask_id);
        untaken.delete(event.data.ask_id);
      }
    };

    const end = (status: ThreadRunOutcome["status"]): void => {
      if (ended) return;
      ended = true;
      unsubscribe();
      input.signal?.removeEventListener("abort", onAbort);
      state.followed = false;
      // Parked: the next run reads on from here. Ended: there is nothing left to read.
      state.followedTo = status === "requires_action" ? last : null;
      settle({
        status,
        asks: status === "requires_action" ? [...openAsks.values()] : [],
        text: lastText,
        ...(usage === undefined ? {} : { usage }),
        ...(error === undefined ? {} : { error }),
      });
      wake?.();
    };

    const take = (event: LiveSessionEvent): void => {
      if (ended) return;
      if (!isEphemeralEvent(event)) {
        if (event.seq <= last) return;
        last = event.seq;
        track(event);
      }
      ready.push(event);
      wake?.();
      if (isEphemeralEvent(event)) return;
      switch (event.type) {
        case "turn.started":
          turnKnown(event.data.turn_id);
          return;
        case "agent.message":
          lastText = event.data.text;
          return;
        case "session.error":
          error = { code: event.data.code, message: event.data.message };
          return;
        case "turn.terminal":
          stopReason = event.data.stop_reason;
          usage = event.data.usage;
          return;
        case "session.status":
          // The turn is over, and with it the run, unless it did not take the run's own message: that is up next.
          if (event.data.status === "idle" && !state.queue.some((item) => item.inputId === sent)) {
            return end(
              stopReason === "error" ? "failed" : stopReason === "interrupted" ? "interrupted" : stopReason === "budget_reached" ? "budget_reached" : "completed",
            );
          }
          break;
        case "agent.tool_result":
          break;
        default:
          return;
      }
      // Parked: every ask made has been said, and every call still running waits on one, so nothing more happens until
      // the caller answers.
      const allSaid = [...state.pendingAsks.keys()].every((id) => openAsks.has(id));
      if (untaken.size === 0 && openAsks.size > 0 && allSaid && openTools.size <= openAsks.size) end("requires_action");
    };

    // Follow live before reading the store, so nothing falls between the two; `take` drops what comes twice.
    let live: LiveSessionEvent[] | null = [];
    const unsubscribe = runtime.subscribe(
      threadId,
      (event) => (live === null ? take(event) : live.push(event)),
      input.coalesceMs === undefined ? undefined : { coalesceMs: input.coalesceMs },
    );
    const onAbort = () => void runtime.interrupt(threadId);
    try {
      if (continues) {
        for (const event of await store.getEventsAfter(threadId, state.turnStartSeq)) {
          if (event.seq > from) take(event);
          else {
            track(event);
            if (event.type === "turn.started") turnKnown(event.data.turn_id);
            else if (event.type === "agent.message") lastText = event.data.text;
          }
        }
      }
      for (const event of live) take(event);
      live = null;

      input.signal?.addEventListener("abort", onAbort, { once: true });
      if (!ended) {
        // Before the answers: a message sent with them reaches the turn they resume.
        if (text !== undefined) sent = (await admit(threadId, state, text, { ...input, historyReplaced, mode: state.running ? "steer" : "follow_up" })).inputId;
        for (const reply of input.replies ?? []) runtime.reply(threadId, reply);
        if (input.signal?.aborted) onAbort();
        // The thread's turns stopped without saying how: its store failed, or it was deleted.
        void state.drainPromise?.then(() => {
          error ??= { code: "turn_failed", message: `Thread ${threadId} stopped before its turn ended.` };
          turnKnown("");
          end("failed");
        });
      }
    } catch (failure) {
      unsubscribe();
      input.signal?.removeEventListener("abort", onAbort);
      throw failure;
    }

    return {
      threadId,
      turnId: await turn,
      outcome,
      events: {
        async *[Symbol.asyncIterator]() {
          try {
            for (;;) {
              while (ready.length > 0) yield ready.shift()!;
              if (ended) return;
              await new Promise<void>((resolve) => (wake = resolve));
              wake = undefined;
            }
          } finally {
            if (!ended) {
              ended = true;
              unsubscribe();
              input.signal?.removeEventListener("abort", onAbort);
              state.followed = false;
              state.followedTo = last;
              leave(new CavemanError("run_left", `Stopped following thread ${threadId} before its run ended.`));
            }
          }
        },
      },
    };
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
      return (threads.get(threadId)?.queue ?? []).map(({ inputId, text, mode, model, interactionMode, createdAt }) => ({
        inputId,
        text,
        mode,
        ...(model === undefined ? {} : { model }),
        ...(interactionMode === undefined ? {} : { interactionMode }),
        createdAt,
      }));
    },

    async send(threadId: string, text: string, opts: SendMessageOptions = {}): Promise<SendMessageReceipt> {
      return deliver(threadId, text, opts);
    },

    async sendAndWait(threadId: string, text: string, opts: SendMessageOptions = {}): Promise<BackendTurnOutcome> {
      return turnOf((await deliver(threadId, text, opts)).inputId);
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

    getOpenAsks(threadId: string): ReadonlyArray<Ask> {
      return [...(threads.get(threadId)?.pendingAsks.values() ?? [])].map(({ ask }) => ask);
    },

    reply(threadId: string, reply: AskReply): boolean {
      const pending = threads.get(threadId)?.pendingAsks.get(reply.ask_id);
      if (pending === undefined || !isReplyTo(pending.ask, reply)) return false;
      pending.settle(reply, "caller");
      return true;
    },

    resolveApproval(threadId: string, askId: string, decision: "allow" | "deny", message?: string): boolean {
      return runtime.reply(threadId, { type: "user.approval", ask_id: askId, decision, ...(message === undefined ? {} : { message }) });
    },

    answerQuestion(
      threadId: string,
      askId: string,
      answer: { readonly text: string; readonly answers?: Readonly<Record<string, string | ReadonlyArray<string>>> },
    ): boolean {
      return runtime.reply(threadId, { type: "user.answer", ask_id: askId, text: answer.text, answers: answer.answers ?? {} });
    },

    async run(threadId: string, input: ThreadRunInput): Promise<ThreadRun> {
      const said = input.text?.trim() || undefined;
      const replies = input.replies ?? [];
      if (said === undefined && replies.length === 0) throw new CavemanError("input_invalid", "A run needs a message or an answer.");
      if (input.clientTools !== undefined) assertClientTools(input.clientTools);
      if (!(await store.getThread(threadId))) await runtime.createThread({ id: threadId, ...(input.model === undefined ? {} : { model: input.model }) }).catch(unlessThreadExists);
      const state = await ensureActive(threadId);
      // A stopped turn takes a moment to end; a message sent right after a stop waits for it.
      if (state.abortController?.signal.aborted) await state.drainPromise;
      // A client that posts its whole conversation with its answers may end it on the message the turn is already on.
      const heard =
        said !== undefined && replies.length > 0 && input.history !== undefined &&
        sameConversation(historyOf(await store.getEventsAfter(threadId, 0)), [...input.history, { role: "user", text: said }]);
      const text = heard ? undefined : said;
      if (state.followed) throw new CavemanError("thread_busy", `Another run is following thread ${threadId}.`);

      const asks = runtime.getOpenAsks(threadId);
      const answered = new Map(replies.map((reply) => [reply.ask_id, reply]));
      const unanswered = asks.filter((ask) => !answered.has(ask.ask_id));
      if (unanswered.length > 0) {
        throw new CavemanError("asks_open", `Thread ${threadId} waits on an answer to ${unanswered.map((ask) => ask.ask_id).join(", ")}.`);
      }
      const mismatched = asks.find((ask) => !isReplyTo(ask, answered.get(ask.ask_id)!));
      if (mismatched !== undefined) {
        throw new CavemanError("input_invalid", `Ask ${mismatched.ask_id} takes a ${REPLY_TYPE[mismatched.kind]}${mismatched.kind === "question" ? ", with a string or a list of strings for each question it answers" : ""}.`);
      }
      if (text !== undefined && state.running && asks.length === 0) {
        throw new CavemanError("thread_busy", `Thread ${threadId} is running a turn.`);
      }
      // An ask that expired while no one followed: its turn went on, and this run says how.
      const unseen = state.followedTo !== null;
      if (text === undefined && asks.length === 0 && !unseen) {
        throw new CavemanError("ask_not_open", `Thread ${threadId} waits on none of ${[...answered.keys()].join(", ")}.`);
      }

      state.followed = true;
      let historyReplaced = false;
      try {
        if (input.history !== undefined && text !== undefined && !state.running) {
          const known = historyOf(await store.getEventsAfter(threadId, 0));
          if (!sameConversation(known, input.history)) {
            historyReplaced = true;
            await emitDurable(threadId, state, "thread.history_replaced", { messages: input.history });
          }
        }
        return await followRun(threadId, state, input, text, asks, unseen, historyReplaced);
      } catch (failure) {
        state.followed = false;
        throw failure;
      }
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
        state = newThreadState(false, 0);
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

/** Someone has to see the ask and decide; the Gate's own five minutes suit a policy service. */
const THREAD_GATE_TIMEOUT_MS = 60 * 60_000;

/** Decides a gated call by asking the thread's caller. A call outside a turn has no one to ask and is refused. */
const threadGateProvider = (active: () => BackendTurnContext | null, timeoutMs: number): GateProvider => ({
  requestApproval: async (request, signal) => {
    const ctx = active();
    if (ctx === null) return { gateId: request.gateId, status: "denied", reason: "No turn is running to ask in." };
    const { decision, message } = await ctx.requestApproval(
      {
        name: request.tool,
        question: request.summary,
        input: request.input,
        ...(request.parentId === undefined ? { tool_use_id: request.callId } : {}),
        expires_at: new Date(Date.now() + timeoutMs).toISOString(),
      },
      signal === undefined ? {} : { signal },
    );
    return {
      gateId: request.gateId,
      status: decision === "allow" ? "approved" : "denied",
      ...(message === undefined ? {} : { reason: message }),
    };
  },
});

/** A caller's tool as the harness runs it: the call parks the turn, and the caller's result is the call's. */
const clientHarnessTool = (tool: ClientTool, active: () => BackendTurnContext | null): HarnessTool => ({
  name: tool.name,
  label: tool.name,
  description: tool.description,
  parameters: tool.input_schema as any,
  execute: async (id: string, input: unknown) => {
    const ctx = active();
    if (ctx === null) throw new CavemanError("interrupted", "No turn is running.");
    const { content, isError } = await ctx.requestTool({ name: tool.name, input, tool_use_id: id });
    return { content: [{ type: "text" as const, text: content }], details: {}, isError };
  },
});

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
    clientToolsKey: string;
    clientTools: ReadonlyArray<ClientTool>;
    /** Over every turn of the thread. */
    usage: Usage;
    activeCtx: BackendTurnContext | null;
  }

  const sessions = new Map<string, LiveEntry>();
  const disallowed = new Set(options.agent?.disallowedTools ?? []);
  // Once per backend: its skills are read now, so an agent whose skills cannot be read fails here, not mid-thread.
  const surface = inProcessSurface(options.agent, { disallowed });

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
    const baseGate = options.agent?.gate;
    const overrideGate = options.gate;
    const mergedRules = [...surface.gateRules, ...(baseGate?.rules ?? []), ...(overrideGate?.rules ?? [])];
    const { entry } = params;
    const mergedProvider = options.gateProvider ?? overrideGate?.provider ?? baseGate?.provider;
    const requireAll = overrideGate?.requireAll ?? baseGate?.requireAll ?? false;
    const gateTimeoutMs = overrideGate?.timeoutMs ?? baseGate?.timeoutMs ?? THREAD_GATE_TIMEOUT_MS;
    const gate: GateConfig | undefined =
      mergedRules.length > 0 || requireAll || mergedProvider !== undefined
        ? {
            ...(baseGate ?? {}),
            ...(overrideGate ?? {}),
            timeoutMs: gateTimeoutMs,
            // With no provider of its own, a gated call asks whoever is on the other end of the thread.
            provider: mergedProvider ?? threadGateProvider(() => entry.activeCtx, gateTimeoutMs),
            rules: mergedRules,
            requireAll,
          }
        : undefined;

    const tools = [...surface.tools, ...entry.clientTools.map((tool) => clientHarnessTool(tool, () => entry.activeCtx))];
    const names = tools.map((t) => t.name);
    const twice = names.find((name, i) => names.indexOf(name) !== i);
    if (twice !== undefined) throw new CavemanError("input_invalid", `Caller tool "${twice}" has the name of one of the agent's own tools.`);
    const declaredToolNames = new Set(names);
    const seedMessages =
      params.initialMessages && params.initialMessages.length > 0
        ? portableMessages(params.initialMessages, declaredToolNames)
        : undefined;

    return new HarnessSession({
      env: params.env,
      loadout: params.loadout,
      model: params.model,
      stream: params.stream,
      instructions: surface.instructions,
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
        askUserQuestion: async (questions, _signal, call) => {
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
            tool_use_id: call.id,
          });
          // Words alone are about everything asked; once answers name their questions, one with none was left blank.
          if (Object.keys(res.answers).length === 0) return questions.map((q) => ({ questionId: q.id, freeText: res.text }));
          return questions.flatMap((q) => {
            const val = res.answers[q.id];
            if (val === undefined) return [];
            return [typeof val === "string" ? { questionId: q.id, selectedOptions: [val], freeText: val } : { questionId: q.id, selectedOptions: [...val] }];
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

  const getOrCreateEntry = async (ctx: BackendTurnContext, modelSpec: string | HarnessModel): Promise<LiveEntry> => {
    const { thread } = ctx;
    const { model, stream, modelKey, provider } = resolveModelAndStream(modelSpec);
    const loadout = selectLoadout(model);
    const loadoutName = String((loadout as any).name ?? "default");
    const existing = sessions.get(thread.id);
    const toolsKey = clientToolsKey(ctx.clientTools);
    // Conversation history of a forked, restarted or replaced thread, from its durable turns.
    const told = ctx.priorMessages.map((m) =>
      m.role === "user"
        ? { role: "user", content: [{ type: "text", text: m.text }], timestamp: Date.now() }
        : { role: "assistant", content: [{ type: "text", text: m.text }], stopReason: "stop", timestamp: Date.now() },
    );

    if (existing) {
      const sameSurface = existing.provider === provider && existing.loadoutName === loadoutName && existing.clientToolsKey === toolsKey && !ctx.historyReplaced;
      if (sameSurface) {
        // Same provider & tool surface: switch model in place preserving full prompt-cache conversation state.
        if (existing.modelKey !== modelKey) existing.session.setModel(model);
        existing.modelKey = modelKey;
        return existing;
      }
      // Another provider, tool surface or history: rebuild HarnessSession, keeping the SAME env!
      const carried = ctx.historyReplaced ? told : existing.session.messages;
      const before = { clientTools: existing.clientTools, clientToolsKey: existing.clientToolsKey };
      existing.clientTools = sortedClientTools(ctx.clientTools);
      existing.clientToolsKey = toolsKey;
      const replaced = existing.session;
      try {
        existing.session = buildSession({
          entry: existing,
          env: existing.env,
          model,
          stream,
          loadout,
          initialMessages: carried,
        });
      } catch (failure) {
        Object.assign(existing, before);
        throw failure;
      }
      replaced.pauseKeepAlive();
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
      clientToolsKey: toolsKey,
      clientTools: sortedClientTools(ctx.clientTools),
      usage: ZERO_USAGE,
      activeCtx: null,
    };

    entry.session = buildSession({ entry, env, model, stream, loadout, initialMessages: told });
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
      client_tools: true,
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

      const entry = await getOrCreateEntry(ctx, chosenModelSpec);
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
      const translator = createHarnessEventTranslator({
        turnId: ctx.turnId,
        emit: (type, data) => {
          pendingDurable.push((ctx.emitDurable as (t: SessionEvent["type"], d: unknown) => Promise<void>)(type, data));
        },
        emitDelta: ctx.emitDelta as (type: EphemeralDeltaEvent["type"], data: unknown) => void,
      });

      try {
        const outcome = await entry.session.runTurn(ctx.text, {
          signal: ctx.signal,
          steering: () => ctx.drainSteers().map((s) => s.text),
          interactionMode: ctx.interactionMode,
          ...(ctx.developerContext === undefined ? {} : { developerContext: ctx.developerContext }),
          ...(ctx.systemContext === undefined ? {} : { systemContext: ctx.systemContext }),
          onEvent: translator.push,
        });

        await Promise.all(pendingDurable);

        const usage = usageOfTurn(outcome.usage);
        entry.usage = addUsage(entry.usage, usage);
        await ctx.emitDurable("session.usage", entry.usage);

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
  /** A live deployment's name or id: threads run its live revision. Instead of `agent`. */
  readonly deployment?: string;
  /** Repository slug (`owner/name`) for Cloud sessions. */
  readonly repo?: string;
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
  if (options.deployment !== undefined && (options.agent !== undefined || options.model !== undefined)) {
    throw new CavemanError("usage", "A deployment brings its own agent and model; pass deployment alone.");
  }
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
          : publishedAgentOf(options.agent);
    const transport = await startCloud(client, {
      agent,
      ...(options.deployment === undefined ? {} : { deployment: options.deployment }),
      ...(options.repo === undefined ? {} : { repo: options.repo }),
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

  const withContext = (heading: string, prior: ReadonlyArray<HistoryMessage>, nextTask: string): string => {
    if (prior.length === 0) return nextTask;
    const excerpt = prior
      .slice(-16)
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text.slice(0, 1200)}`)
      .join("\n\n");
    return `${heading}:\n${excerpt}\n\n---\nCurrent request:\n${nextTask}`;
  };

  /** A Cloud session keeps its computer and cannot be rewound, so the message says what the conversation is now. */
  const retell = (prior: ReadonlyArray<HistoryMessage>, nextTask: string): string =>
    prior.length === 0
      ? `Earlier messages were withdrawn. Start again from this request:\n${nextTask}`
      : withContext("Earlier messages were edited. The conversation now reads", prior, nextTask);

  /** A Cloud session takes words only, so what the application says beside a message goes ahead of it. */
  const messageOf = (ctx: BackendTurnContext, text: string): string => {
    const context = [ctx.systemContext, ctx.developerContext].filter((value) => value !== undefined && value.trim() !== "");
    return context.length === 0 ? text : `Context from the application:\n${context.join("\n\n")}\n\n---\n${text}`;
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
        const firstTask = withContext("Prior conversation context (forked thread)", ctx.priorMessages, ctx.text);
        handle = await startHandle(ctx.thread, messageOf(ctx, firstTask), ctx.model);
        mailAccepted = true;
      } else {
        expectedMailId = await handle.transport.message(messageOf(ctx, ctx.historyReplaced ? retell(ctx.priorMessages, ctx.text) : ctx.text));
      }

      const onAbort = () => {
        void handle!.transport.send({ type: "user.interrupt" }).catch(() => undefined);
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      let lastMessage = "";
      let stopReason: StopReason = "end_turn";
      const usageBefore = handle.lastUsage;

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
            return { stopReason: "error", usage: ZERO_USAGE };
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
              if (!handler && ctx.clientTools.some((tool) => tool.name === ask.name)) {
                const { content, isError } = await ctx.requestTool({
                  name: ask.name,
                  input: ask.input,
                  ...(ask.tool_use_id === undefined ? {} : { tool_use_id: ask.tool_use_id }),
                });
                await handle.transport.send({ type: "user.tool_result", ask_id: ask.ask_id, content, is_error: isError });
                continue;
              }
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
              const { ask_id: _id, kind: _kind, ...approval } = ask;
              const decision = await ctx.requestApproval(approval);
              await handle.transport.send({
                type: "user.approval",
                ask_id: ask.ask_id,
                decision: decision.decision,
                ...(decision.message === undefined ? {} : { message: decision.message }),
              });
              continue;
            }
            if (ask.kind === "question") {
              const { ask_id: _id, kind: _kind, ...question } = ask;
              const ans = await ctx.requestQuestion(question);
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

      return { stopReason, text: lastMessage, usage: usageSince(usageBefore, handle.lastUsage) };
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
