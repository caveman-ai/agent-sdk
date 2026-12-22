export type AgentStatus = "idle" | "streaming" | "complete" | "error" | "detached";

export interface AgentToolCall {
  readonly id: string;
  readonly name: string;
  /** Truncated argument summary as sent on the wire, not the full arguments. */
  readonly args: string;
  readonly status: "running" | "completed" | "failed";
  readonly detail: string;
}

export interface AgentUsage {
  readonly in: number;
  readonly out: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** Null when any message in the turn was unpriced: the total is unknown, not zero. */
  readonly costUsd: number | null;
}

export interface AgentError {
  readonly message: string;
  readonly retryable: boolean;
}

export interface AgentGap {
  readonly error: "cave_serve_events_gap";
  /** The sequence this client asked to resume from. */
  readonly requestedSeq: number;
  /** The oldest sequence the server still held. Everything between is lost. */
  readonly earliestSeq: number;
}

export interface AgentState {
  readonly status: AgentStatus;
  readonly text: string;
  readonly thinking: string;
  readonly tools: readonly AgentToolCall[];
  readonly usage: AgentUsage | null;
  readonly route: { readonly model: string; readonly reason: string } | null;
  readonly stopReason: string | null;
  readonly error: AgentError | null;
  /** Set when the server could not replay a span this client missed. */
  readonly gap: AgentGap | null;
}

export declare const INITIAL_STATE: AgentState;

export interface SessionGap {
  /** The sequence this client asked to resume from. */
  readonly requestedSeq: number;
  /** The oldest sequence the server still held. Everything between is lost. */
  readonly earliestSeq: number;
}

export interface SessionState {
  readonly events: readonly ({ kind: string } & Record<string, any>)[];
  readonly status: SessionStatus;
  /**
   * History before this point was evicted from the server's bounded window.
   * The transcript is complete from here: the server sends the whole retained
   * window after the gap and keeps streaming. Not an error.
   */
  readonly gap: boolean;
  readonly lastGap: SessionGap | null;
}

export type SessionStatus = "connecting" | "streaming" | "complete" | "error" | "cancelled";

export declare const SESSION_INITIAL_STATE: SessionState;

/**
 * Append one Pebble frame and derive multi-run session status. Pure.
 *
 * A server gap notice (`{ error: "cave_serve_events_gap", … }`) is recorded on
 * `gap`/`lastGap` and never appended to `events`.
 */
export declare function reduceSessionEvent(
  state: SessionState,
  event: ({ kind: string } | { error: "cave_serve_events_gap" }) & Record<string, any>,
): SessionState;

/** Fold one Pebble v1 `TurnEvent` into agent state. Pure. */
export declare function reduceAgentEvent(state: AgentState, event: { kind: string } & Record<string, any>): AgentState;

export interface UseAgentOptions {
  /**
   * Same-origin base path your app serves, e.g. `/api/agent`. It must proxy
   * `POST /runs` and `GET /runs/:id/events` to the agent server with the bearer
   * token attached. There is deliberately no token option: that credential
   * spends money and must not reach the browser.
   */
  readonly api: string;
}

export interface UseAgentResult extends AgentState {
  readonly runId: string | null;
  /** Submit one run. Resolves with its id as soon as the server accepts it. */
  submit(input: string): Promise<string>;
  /**
   * Attach to a run this hook did not submit — after a reload, or from another
   * tab. The server replays the run's events from the beginning, so this
   * rebuilds the same state an uninterrupted stream would have produced.
   *
   * The server's event window is bounded and in-memory. A run that settled long
   * ago, or one whose events an instance restart discarded, has no stream left
   * to attach to and surfaces as a closed stream; `GET /runs/:id` is the record.
   */
  watch(runId: string): void;
  /**
   * Stop watching without cancelling. `DELETE /runs/:id` exists; this method
   * deliberately does not call it. Reattach with `watch`.
   */
  stopWatching(): void;
}

export declare function useAgent(options: UseAgentOptions): UseAgentResult;

export interface UseSessionOptions {
  /**
   * Same-origin base path your app serves, e.g. `/api/agent`. It must proxy
   * `GET /sessions/:id/events` (or the `/ws` upgrade), `POST
   * /sessions/:id/messages`, and `DELETE /sessions/:id` to the agent server
   * with the bearer token attached. There is deliberately no token option: that
   * credential spends money and must not reach the browser.
   */
  readonly api: string;
  readonly sessionId: string;
  readonly transport?: "sse" | "ws";
}

export interface SessionSendOptions {
  readonly author?: string;
  readonly mode?: "followUp" | "steer";
}

export interface UseSessionResult {
  readonly events: SessionState["events"];
  send(
    text: string,
    options?: SessionSendOptions,
  ): Promise<{ readonly runId: string; readonly queued: boolean } | undefined>;
  /** Cancel the active run, drop the queue, and stop reconnecting. */
  cancel(): Promise<void>;
  readonly status: SessionStatus;
  readonly gap: SessionState["gap"];
  readonly lastGap: SessionState["lastGap"];
}

export declare function useSession(options: UseSessionOptions): UseSessionResult;

export type ThreadPhase =
  | "idle"
  | "sending"
  | "working"
  | "awaiting_approval"
  | "awaiting_input"
  | "awaiting_plan"
  | "stopping"
  | "stuck_stopping"
  | "error";

export interface ThreadMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly thinking?: string;
  readonly createdAt?: string;
  readonly turnId?: string;
  readonly inputId?: string;
  readonly optimistic?: boolean;
}

export interface ThreadWorkGroup {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly status: "running" | "completed" | "failed";
  readonly output: string;
  readonly isError: boolean;
  readonly turnId?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

export interface ThreadTasksState {
  readonly explanation?: string;
  readonly steps: ReadonlyArray<{ readonly step: string; readonly status: "pending" | "in_progress" | "completed" }>;
  readonly done: number;
  readonly total: number;
}

export interface ThreadProposedPlan {
  readonly planId: string;
  readonly title?: string;
  readonly plan: string;
  readonly status: "pending" | "approved" | "revising" | "implementing" | "rejected";
}

export interface ThreadQueuedItem {
  readonly inputId: string;
  readonly text: string;
  readonly mode: "follow_up" | "steer";
  readonly createdAt?: string;
}

export interface ThreadStreamingToolArgs {
  readonly id: string;
  readonly name: string;
  readonly rawArgs: string;
}

export interface ThreadUiBlock {
  readonly id: string;
  readonly component: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly streaming: boolean;
  readonly fallback_markdown: string;
  readonly turnId?: string;
}

export interface ThreadViewState {
  readonly thread: Record<string, any> | null;
  readonly capabilities: Record<string, boolean> | null;
  readonly status: "connecting" | "idle" | "running" | "error";
  readonly phase: ThreadPhase;
  readonly hasMoreBefore: boolean;
  /** The conversation was edited: nothing from before its first message here belongs to it. */
  readonly historyReplaced: boolean;
  readonly oldestSeq: number | null;
  readonly newestSeq: number | null;
  readonly messages: readonly ThreadMessage[];
  readonly streamingText: string;
  readonly streamingThinking: string;
  readonly streamingToolArgs: Readonly<Record<string, ThreadStreamingToolArgs>>;
  readonly uiBlocks: readonly ThreadUiBlock[];
  readonly workGroups: readonly ThreadWorkGroup[];
  /** Every approval and question that waits on an answer. */
  readonly openAsks: readonly Record<string, any>[];
  /** The last approval asked that still waits. */
  readonly pendingApproval: Record<string, any> | null;
  readonly pendingQuestions: Record<string, any> | null;
  readonly proposedPlan: ThreadProposedPlan | null;
  readonly tasks: ThreadTasksState;
  readonly subagents: readonly Record<string, any>[];
  readonly checkpoints: readonly Record<string, any>[];
  readonly queue: readonly ThreadQueuedItem[];
  readonly usage: {
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cost_usd: number;
  };
  readonly error: { readonly code: string; readonly message: string } | null;
}

export declare const THREAD_INITIAL_STATE: ThreadViewState;
export declare function hydrateThreadSnapshot(snapshot: Record<string, any>): ThreadViewState;
export declare function prependThreadHistory(current: ThreadViewState, page: Record<string, any>): ThreadViewState;
export declare function reduceThreadEvent(prev: ThreadViewState, event: { readonly type: string; readonly seq?: number; readonly created_at?: string; readonly data?: any }): ThreadViewState;

export interface UseThreadOptions {
  readonly api: string;
  readonly threadId: string;
  readonly tail?: number;
}

export interface UseThreadResult extends ThreadViewState {
  readonly loadingOlder: boolean;
  loadOlder(limit?: number): Promise<void>;
  send(text: string, options?: { readonly mode?: "follow_up" | "steer"; readonly model?: string; readonly interactionMode?: "default" | "plan" }): Promise<any>;
  steer(text: string, options?: { readonly model?: string }): Promise<any>;
  interrupt(): Promise<any>;
  forceStop(): Promise<any>;
  approve(askId: string, decision: "allow" | "deny", message?: string): Promise<any>;
  answerQuestion(askId: string, text: string, answers?: Record<string, string | readonly string[]>): Promise<any>;
  decidePlan(planId: string, decision: "approve" | "revise" | "reject", feedback?: string): Promise<any>;
  createCheckpoint(label?: string): Promise<any>;
  rollback(checkpointId: string): Promise<any>;
  fork(options?: { readonly upToSeq?: number; readonly title?: string }): Promise<any>;
  editQueued(inputId: string, text: string): Promise<any>;
  removeQueued(inputId: string): Promise<any>;
}

export declare function useThread(options: UseThreadOptions): UseThreadResult;

export interface UseModelSelectionOptions {
  readonly provider?: string;
  readonly threadId?: string;
  readonly models?: ReadonlyArray<{ readonly id: string; readonly label?: string; readonly options?: ReadonlyArray<any> }>;
  readonly defaultModel?: string;
  readonly storageKey?: string;
  readonly maxThreads?: number;
}

export interface UseModelSelectionResult {
  readonly model: string;
  readonly options: Readonly<Record<string, string | boolean>>;
  readonly descriptor: Record<string, any> | null;
  setModel(model: string): void;
  setOption(key: string, value: string | boolean): void;
}

export declare function useModelSelection(options?: UseModelSelectionOptions): UseModelSelectionResult;

export declare function useStickyScroll(
  dependency: unknown,
  options?: { readonly thresholdPx?: number },
): {
  readonly containerRef: { current: HTMLElement | null };
  readonly isPinned: boolean;
  scrollToBottom(): void;
};

export declare function useQuestionHotkeys(options: {
  readonly active: boolean;
  readonly optionCount: number;
  readonly onSelect?: (index: number) => void;
  readonly onSubmit?: (index: number) => void;
  readonly autoAdvanceMs?: number;
}): void;

export declare function useTypeToFocus(options: {
  readonly targetRef: { current: HTMLElement | null };
  readonly enabled?: boolean;
}): void;

export interface PreservedStateStore {
  get<T>(scopeKey: string, blockId: string, fallback: T): T;
  set<T>(scopeKey: string, blockId: string, nextOrUpdater: T | ((prev: T) => T), fallback: T): T;
  clearScope(scopeKey: string): void;
  subscribe(scopeKey: string, blockId: string, listener: () => void): () => void;
  size(): number;
}

export declare function createPreservedStateStore(options?: { readonly maxScopes?: number }): PreservedStateStore;

export declare function usePreservedBlockState<T>(
  scopeKey: string,
  blockId: string,
  initialState: T,
  store?: PreservedStateStore,
): readonly [T, (next: T | ((prev: T) => T)) => T];
