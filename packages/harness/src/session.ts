/**
 * The harness as a library: one conversation over many user turns, for a host that runs the agent inside its own app
 * (the Caveman Code app's Caveman engine). The host brings the model and how to stream it (its credentials, routing and
 * egress), where tools run (an ExecEnv), its MCP tools, the tools it declares itself, and its instructions. The session
 * brings what the CLI run measured, unchanged: the loadout's surface and prompt, the policy (bounded autonomy,
 * transient retries with the same request), the wire knobs and the Anthropic cache keep-alive.
 *
 * What a host needs that a benchmark run does not:
 * - Turns: `runTurn(content)` runs the loop to the model's final answer on the conversation so far, and `messages` is
 *   the conversation after it (what a host saves to resume, roll back or fork). The policy's counts start fresh each
 *   turn; the tools, their background processes and exec cells live as long as the session.
 * - Steering: text the host queues while a turn runs reaches the model after the current tool calls.
 * - Approvals and hooks: `beforeCall` sees every call, direct or made from a program or an exec cell, and may refuse it;
 *   the model reads the reason as the call's result. Nested calls are events, so a transcript can show them.
 * - The keep-alive outlives a turn: while the person reads and types, the cache stays warm up to the loadout's ping
 *   limit (12 pings at 270 s: 54 minutes), and the next turn finds its prefix cached. Pings between turns are billed to
 *   the next turn.
 * - Compaction: when a request would carry more than `compactAt` of the model's context window, the conversation so far
 *   becomes one summary (asked of the same model on the same prefix, so it reads from the cache), and the work goes on
 *   from it.
 */
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import {
  runAgentLoop, runAgentLoopContinue, type AgentEvent, type AgentLoopConfig, type AgentMessage, type AgentTool, type StreamFn, type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  createInitialSystemMessage, isRetryableAssistantError, toToolDeclaration, type Api, type AssistantMessage, type ImageContent, type Model, type TextContent, type Usage,
} from "@earendil-works/pi-ai";
import type { ExecEnv } from "./env/types.ts";
import { createGateHook, type GateConfig, type GateDecision, type GateRequest } from "./gate.ts";
import { CacheKeepAlive, type KeepAliveUsage } from "./keepalive.ts";
import { LeverState } from "./levers.ts";
import { shellSettingsOf, type Loadout } from "./loadout.ts";
import type { McpToolHandle } from "./mcp.ts";
import { costOf, thinkingLevelFor, type Effort } from "./models.ts";
import { mergeBudgets, Policy, type Budgets } from "./policy.ts";
import { buildTools, envBlock, retryDelayMs, systemPromptOf } from "./run.ts";
import type { NestedCall, NestedHooks } from "./tools/hooks.ts";
import { createPlanningTools, type PlanningHooks, type PlanStep, type PlanUpdateInput, type ProposedPlanInput } from "./tools/planning.ts";
import type { ProgramAsk, ProgramExtras, ProgramSubagent } from "./tools/program.ts";
import { estimateTokens as estimateTextTokens, type TokenEstimate } from "./tools/tokens.ts";
import { Recorder } from "./trace.ts";
import { wireSetup } from "./wire.ts";

export type { NestedCall } from "./tools/hooks.ts";

/** A call the model is about to make: a direct tool call (no parentId) or one a program or exec cell makes. */
export interface CallInfo {
  id: string;
  name: string;
  args: unknown;
  parentId?: string;
  mcp?: { server: string; tool: string };
}

export interface SessionHooks {
  /** A reason refuses the call: it does not run, and the model reads the reason. Undefined lets it run. */
  beforeCall?(call: CallInfo, signal: AbortSignal | undefined): Promise<string | undefined>;
  /** A note appended to a direct call's text result (a PostToolUse hook); undefined adds nothing. */
  afterCall?(call: CallInfo, result: { text: string; isError: boolean }): Promise<string | undefined>;
}

export type SessionEvent =
  /** Pi's agent events, as the CLI's trace sees them: messages (streamed), tool executions, turns. */
  | { type: "pi"; event: AgentEvent }
  | { type: "nested_start"; call: NestedCall }
  | { type: "nested_end"; call: NestedCall; result: unknown; isError: boolean }
  /** A request outside the conversation: a cache keep-alive ping, or the summary call of a compaction. */
  | { type: "side_usage"; kind: "cache_keepalive" | "compaction"; usage: TurnUsage }
  | { type: "compacted"; summaryTokens: number; before: number }
  | { type: "retry"; attempt: number; of: number; delayMs: number; error: string | undefined }
  | { type: "gate_requested"; request: GateRequest }
  | { type: "gate_decided"; request: GateRequest; decision: GateDecision }
  | { type: "plan_updated"; explanation?: string; plan: PlanStep[] }
  | { type: "plan_proposed"; title?: string; planMarkdown: string };

export interface TurnUsage {
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  /** List-price dollars, or null when the model has no price. */
  costUsd: number | null;
}

export interface TurnOutcome {
  status: "finished" | "stopped" | "error";
  /** done, aborted, loop_repeat, empty_turns, output_cap, provider_error, provider_unavailable, harness_error. */
  stopReason: string;
  error?: string;
  /** The model's last answer in the turn. */
  finalText: string;
  /** Every request of the turn, side requests and pings since the last turn included. */
  usage: TurnUsage;
}

export interface TurnOptions {
  signal?: AbortSignal;
  onEvent?: (event: SessionEvent) => void;
  /** Steering the host queued since the last call: drained after each batch of tool calls. */
  steering?: () => string[];
  /** Per-turn system context injected cleanly without mutating the cached session prefix. */
  systemContext?: string;
  /** Per-turn developer context injected cleanly without mutating the cached session prefix. */
  developerContext?: string;
  /** Interaction mode for this turn: "plan" instructs the model to research and propose a plan without editing files. */
  interactionMode?: "default" | "plan";
  /** Optional per-turn budget caps (`usd`, `tokens`, `wall_s`, `requests`); the tighter of these and the loadout's apply. */
  budgets?: Budgets;
}

export interface CompactOptions {
  signal?: AbortSignal;
  onEvent?: (event: SessionEvent) => void;
  /** What the person asked the summary to keep or focus on, in their words. */
  instructions?: string;
}

export interface CompactionOptions {
  /** Share of the context window past which compaction runs (default 0.8; 0 turns compaction off). */
  triggerShare?: number;
  /** Hard token ceiling for auto-compaction (overrides `compactMaxTokens`). */
  maxTokens?: number;
  /**
   * Number of most-recent user turns kept verbatim after the compaction summary (default 0), as far as they fit: what is
   * kept never fills more than half of the room under the line, so the next compaction is not right behind this one. A
   * turn too long for that is cut at its latest steps that fit.
   */
  keepRecentTurns?: number;
  /** At most this many tokens of those turns. */
  keepRecentTokens?: number;
  /** Token estimator for unmeasured messages since the last assistant usage ("bytes4" | "dense", default "bytes4"). */
  estimator?: TokenEstimate;
}

export interface HarnessSessionOptions {
  model: Model<Api>;
  /** Streams one request: pi-ai's streamSimple on the host's models (their credentials, routing and egress). */
  stream: StreamFn;
  /** Undefined: the model's own default (no reasoning level sent). */
  effort?: Effort | undefined;
  loadout: Loadout;
  env: ExecEnv;
  /** Optional named execution hands exposed inside `program` as `hands.<name>.{bash, read, write, edit}`. */
  hands?: Readonly<Record<string, ExecEnv>>;
  /** Optional side-call model handler exposed inside `program` as `ask(prompt, { json, model, maxCostUsd })`. */
  programAsk?: ProgramAsk;
  /** Optional child subagent spawner exposed inside `program` as `subagent(target, task, opts)`. */
  subagent?: ProgramSubagent;
  /** MCP tools reached from programs (compact) or exec cells (exec), or one declared tool each, per loadout.mcp.exposure (app-general: one tool each). */
  mcp?: readonly McpToolHandle[];
  /** Tools the host declares itself, after the surface's (tools that wait on a person, answer with an image, load a skill). */
  tools?: AgentTool<any>[];
  /** Host text after the loadout's prompt (repository instructions, the runtime's); the whole system prompt on a loadout with no sections (app-general). Fixed for the session. */
  instructions?: string;
  /** Additional developer-level instructions appended after `instructions` in the fixed session prefix. */
  developerInstructions?: string;
  /**
   * The conversation's own id, sent as the provider's session id and prompt cache key (OpenAI routes requests with one
   * key to the same cache). A host that restores a conversation passes the same id, so the new session goes on reading
   * the cache the last one wrote. At most 64 characters (OpenAI's limit for the key). Default: a random id per session.
   */
  sessionId?: string;
  /** First-class planning, structured user-question, and subagent delegation hooks exposed as tools on the session. */
  planning?: PlanningHooks;
  /** A restored conversation (as `messages` gave it), without the system message. */
  messages?: AgentMessage[];
  hooks?: SessionHooks;
  /** Caveman Gate: fail-closed human approval enforcement on direct and nested tool calls. */
  gate?: GateConfig;
  /** The fetch the cache keep-alive re-sends through (default the global one). */
  fetch?: typeof fetch;
  /** Share of the context window past which the conversation is compacted (default 0.8; 0 turns it off). */
  compactAt?: number;
  /**
   * Hard token ceiling for auto-compaction. Defaults to the model's lowest long-context pricing tier cliff
   * (e.g. 200k / 272k) when declared, or 250,000 on very large (>= 400k) context windows so long chats do not
   * re-read 500k–800k tokens on every turn. Pass 0 or Infinity to use `compactAt * contextWindow` only.
   */
  compactMaxTokens?: number;
  /** Fine-grained compaction controls: trigger share, preserved tail turns, and calibrated token estimator. */
  compaction?: CompactionOptions;
}

/** OpenAI's limit for prompt_cache_key, which the session id becomes. */
const MAX_SESSION_ID = 64;

const ZERO: TurnUsage = { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, costUsd: 0 };
const COST_PROBE_USAGE: Usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** A summary's output cap, its reasoning included. */
const SUMMARY_MAX_TOKENS = 32_000;

const SUMMARY_REASON = {
  full: "Your context is nearly full, so this conversation is about to be replaced by a summary that you write now.",
  asked: "The user asked to compact this conversation: it is about to be replaced by a summary that you write now.",
} as const;

const SUMMARY_INSTRUCTION = [
  "Write everything you need to continue the work without it: the user's requests and constraints (in their words where it matters),",
  "what has been done (files changed, commands run and what they showed), decisions and why, what is still open, and the next steps.",
  "Keep exact paths, names, numbers and error messages. Reply with the summary only, no tool calls.",
].join(" ");

/** Why a conversation is compacted: it reached the line (the work goes on), or the person asked (their message is next). */
type CompactionCause = { kind: "full" } | { kind: "asked"; instructions?: string };

const summaryRequest = (cause: CompactionCause): string => {
  const focus = cause.kind === "asked" ? cause.instructions?.trim() : undefined;
  return [SUMMARY_REASON[cause.kind], SUMMARY_INSTRUCTION, ...(focus ? [`The user asks of the summary: ${focus}`] : [])].join(" ");
};

const SUMMARY_PREFIX = "[harness] The conversation before this point was compacted. Summary:";

/** Whether a user message is the harness's compaction summary (a host's transcript leaves it out). */
export function isCompactionSummary(text: string): boolean {
  return text.startsWith(SUMMARY_PREFIX);
}

const textOf = (message: AgentMessage | undefined): string =>
  message?.role === "assistant" ? message.content.map((part) => (part.type === "text" ? part.text : "")).join("") : "";

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((done) => {
    if (signal.aborted) return done(false);
    const onAbort = () => {
      clearTimeout(timer);
      done(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      done(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Token threshold past which `HarnessSession` compacts the conversation.
 * Uses `compactAt * contextWindow`, capped by `compactMaxTokens` (or by default the model's lowest
 * long-context pricing tier cliff, or 250k on >= 400k context windows). Returns 0 when compaction is off.
 */
export function compactionThreshold(
  model: Pick<Model<Api>, "contextWindow" | "cost">,
  compactAt = 0.8,
  compactMaxTokens?: number,
): number {
  const window = model.contextWindow;
  if (!(compactAt > 0) || !(window > 0)) return 0;
  const shareLimit = compactAt * window;
  if (compactMaxTokens !== undefined) {
    return compactMaxTokens > 0 && Number.isFinite(compactMaxTokens)
      ? Math.min(shareLimit, compactMaxTokens)
      : shareLimit;
  }
  const tiers = (model.cost as { tiers?: ReadonlyArray<{ inputTokensAbove?: number }> } | undefined)?.tiers;
  const cliffs = (tiers ?? [])
    .map((tier) => tier.inputTokensAbove)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  if (cliffs.length > 0) return Math.min(shareLimit, Math.min(...cliffs));
  if (window >= 400_000) return Math.min(shareLimit, 250_000);
  return shareLimit;
}

/** Tokens a response's request and answer held; a message restored without usage (another engine's) counts none. */
const tokensOf = (usage: { input: number; cacheRead: number; cacheWrite: number; output: number } | undefined) =>
  usage === undefined ? 0 : (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + (usage.output ?? 0);

/** Estimated tokens of messages that have no usage yet (since the last response). */
function estimateMessageTokens(messages: readonly AgentMessage[], mode: TokenEstimate = "bytes4"): number {
  let total = 0;
  for (const message of messages) {
    const serialized = JSON.stringify((message as { content?: unknown }).content ?? "", (_key, value: unknown) => {
      if (!isImagePart(value)) return value;
      total += IMAGE_TOKENS;
      return "";
    });
    total += mode === "dense" ? estimateTextTokens(serialized, "dense") : Math.ceil(serialized.length / 4);
  }
  return total;
}

/** What an image costs a request, about: providers price it by its dimensions, never by the size of its file. */
const IMAGE_TOKENS = 1_600;

const isImagePart = (value: unknown): boolean =>
  typeof value === "object" && value !== null && (value as { type?: unknown }).type === "image" && typeof (value as { data?: unknown }).data === "string";

function isSummaryMessage(message: AgentMessage): boolean {
  if (message.role !== "user") return false;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return isCompactionSummary(content);
  if (!Array.isArray(content)) return false;
  const text = content.map((part: { type?: string; text?: string }) => (part.type === "text" ? (part.text ?? "") : "")).join("");
  return isCompactionSummary(text);
}

/**
 * Ordered candidate split points (`messages.slice(0, splitAt)` to summarize, `messages.slice(splitAt)`
 * preserved verbatim) from most-preserved to least-preserved:
 * 1. Turn boundaries keeping `keepRecentTurns` down to 1 trailing non-summary user turn (always folding
 *    at least one non-summary message into the summary when a leading summary already exists).
 * 2. Safe intra-turn boundaries right before `assistant` messages inside the final turn so `toolCall`
 *    messages are never separated from their `toolResult` messages when an active turn is oversized.
 * 3. Full-history fallback (`messages.length`, empty preserved tail).
 */
function compactionSplitCandidates(messages: readonly AgentMessage[], keepRecentTurns: number): number[] {
  const keep = Math.max(0, Math.floor(keepRecentTurns));
  if (keep === 0 || messages.length === 0) return [messages.length];
  const hasLeadingSummary = isSummaryMessage(messages[0]!);
  const minSummarizeEnd = hasLeadingSummary ? 2 : 1;
  const userStarts: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "user" && !isSummaryMessage(msg)) userStarts.push(i);
  }
  const candidates: number[] = [];
  const seen = new Set<number>();
  const add = (index: number) => {
    if (index < minSummarizeEnd || index > messages.length || seen.has(index)) return;
    seen.add(index);
    candidates.push(index);
  };
  const maxKeep = Math.min(keep, userStarts.length);
  for (let k = maxKeep; k >= 1; k--) {
    add(userStarts[userStarts.length - k]!);
  }
  const lastUserStart = userStarts.at(-1);
  if (lastUserStart !== undefined) {
    for (let i = lastUserStart + 1; i < messages.length; i++) {
      if (messages[i]!.role === "assistant") add(i);
    }
  }
  if (!seen.has(messages.length)) candidates.push(messages.length);
  return candidates;
}

/** What a summary's request takes from the turn's: the same prefix, reasoning and wire rewrites. */
type SummaryConfig = Pick<AgentLoopConfig, "model" | "convertToLlm" | "reasoning" | "cacheRetention" | "maxRetries" | "onPayload">;

const toLlm: AgentLoopConfig["convertToLlm"] = (messages) => messages.filter((message) =>
  message.role === "system" || message.role === "user" || message.role === "assistant" || message.role === "toolResult");

export class HarnessSession {
  readonly env: ExecEnv;
  #model: Model<Api>;
  #loadout: Loadout;
  #effort: Effort | undefined;
  readonly #options: HarnessSessionOptions;
  readonly #tools: AgentTool<any>[];
  readonly #disposeTools: () => Promise<void>;
  readonly #system: AgentMessage | undefined;
  #history: AgentMessage[];
  #turns = 0;
  #running = false;
  /** The messages the running loop has ended so far, not yet in the history. */
  #adding: AgentMessage[] | undefined;
  #closed = false;
  readonly #sessionId: string;
  readonly #keepalive: CacheKeepAlive | undefined;
  /** Where keep-alive pings are billed: the running turn's recorder, else the next turn. */
  #pingSink: ((usage: KeepAliveUsage | undefined, latencyMs: number, error: string | undefined) => void) | undefined;
  #idle: TurnUsage = { ...ZERO };
  /** The running turn's side-request counter (pings, compaction summaries). */
  #sideSink: ((kind: string, message: AssistantMessage, latencyMs: number) => void) | undefined;
  /** The running turn's event sink (nested calls reach the host through it). */
  #emit: ((event: SessionEvent) => void) | undefined;
  readonly #gateBeforeCall: ((call: CallInfo, signal: AbortSignal | undefined) => Promise<string | undefined>) | undefined;

  constructor(options: HarnessSessionOptions) {
    if (options.sessionId !== undefined && (options.sessionId.trim() === "" || options.sessionId.length > MAX_SESSION_ID)) {
      throw new Error(`sessionId: 1 to ${MAX_SESSION_ID} characters`);
    }
    this.#options = options;
    this.#sessionId = options.sessionId ?? randomUUID();
    this.env = options.env;
    this.#model = options.model;
    this.#loadout = options.loadout;
    this.#effort = options.effort;
    this.#gateBeforeCall = options.gate === undefined
      ? undefined
      // Not the host's session id: a gate's id is made from it, and a restored conversation must ask again.
      : createGateHook({ ...options.gate, sessionId: options.gate.sessionId ?? randomUUID() }, (ev) => this.#emit?.(ev));
    const shell = shellSettingsOf(options.loadout);
    if (Object.keys(shell).length > 0) {
      if (options.env.configureShell === undefined) throw new Error(`env ${options.env.id}: this env does not apply the loadout's shell flags`);
      options.env.configureShell(shell);
    }
    const nested: NestedHooks = {
      before: async (call, signal) => {
        const info: CallInfo = { id: call.id, name: call.name, args: call.args, parentId: call.parentId, ...(call.mcp === undefined ? {} : { mcp: call.mcp }) };
        const gated = await this.#gateBeforeCall?.(info, signal);
        if (gated !== undefined) return gated;
        return options.hooks?.beforeCall?.(info, signal);
      },
      start: (call) => this.#emit?.({ type: "nested_start", call }),
      end: (call, outcome) => this.#emit?.({ type: "nested_end", call, result: outcome.result, isError: outcome.isError }),
    };
    const programExtras: ProgramExtras | undefined =
      options.hands === undefined && options.subagent === undefined && options.programAsk === undefined
        ? undefined
        : {
          ...(options.hands === undefined ? {} : { hands: options.hands }),
          ...(options.subagent === undefined ? {} : { subagent: options.subagent }),
          ...(options.programAsk === undefined ? {} : { enableAsk: true }),
        };
    const built = buildTools(options.loadout, options.env, options.model.input.includes("image"), options.mcp ?? [], undefined, options.programAsk, nested, programExtras);
    const planningTools = options.planning === undefined
      ? []
      : createPlanningTools({
        ...(options.planning.onPlanUpdated === undefined
          ? {}
          : {
            onPlanUpdated: async (update: PlanUpdateInput) => {
              this.#emit?.({
                type: "plan_updated",
                ...(update.explanation === undefined ? {} : { explanation: update.explanation }),
                plan: update.plan,
              });
              await options.planning!.onPlanUpdated!(update);
            },
          }),
        ...(options.planning.onPlanProposed === undefined
          ? {}
          : {
            onPlanProposed: async (proposal: ProposedPlanInput) => {
              this.#emit?.({
                type: "plan_proposed",
                ...(proposal.title === undefined ? {} : { title: proposal.title }),
                planMarkdown: proposal.planMarkdown,
              });
              await options.planning!.onPlanProposed!(proposal);
            },
          }),
        ...(options.planning.askUserQuestion === undefined ? {} : { askUserQuestion: options.planning.askUserQuestion }),
        ...(options.planning.runSubagent === undefined ? {} : { runSubagent: options.planning.runSubagent }),
      });
    this.#tools = [...built.tools, ...planningTools, ...(options.tools ?? [])];
    this.#disposeTools = built.dispose;
    const prompt = [systemPromptOf(options.loadout, options.env), options.instructions?.trim(), options.developerInstructions?.trim()]
      .filter((part) => part !== undefined && part !== "")
      .join("\n\n");
    this.#system = createInitialSystemMessage(prompt, this.#tools.map(toToolDeclaration)) as AgentMessage | undefined;
    this.#history = portableMessages(options.messages ?? [], new Set(this.#tools.map((tool) => tool.name)));
    this.#turns = this.#history.some((message) => message.role === "user") ? 1 : 0;
    const keepaliveS = options.loadout.wire.anthropic?.keepalive_s;
    if (keepaliveS !== undefined && options.model.api === "anthropic-messages") {
      this.#keepalive = new CacheKeepAlive({
        intervalMs: keepaliveS * 1000,
        maxPerGap: options.loadout.wire.anthropic?.keepalive_max ?? 12,
        idleMaxPerGap: options.loadout.wire.anthropic?.idle_keepalive_max ?? 4,
        base: options.fetch ?? globalThis.fetch.bind(globalThis),
        onPing: (usage, latencyMs, error) => this.#pingSink === undefined ? this.#billIdle(usage) : this.#pingSink(usage, latencyMs, error),
      });
    }
  }

  get model(): Model<Api> {
    return this.#model;
  }

  get loadout(): Loadout {
    return this.#loadout;
  }

  /**
   * The conversation so far, without the system message: what a host saves. While a turn runs it holds every message that
   * has ended (the person's, the model's calls, their results), so a host that saves it as the turn goes can restore a
   * turn its process did not finish.
   */
  get messages(): AgentMessage[] {
    return this.#adding === undefined ? [...this.#history] : this.#merged(this.#adding);
  }

  /** The declared tools' names (the surface's, then the host's). */
  get toolNames(): string[] {
    return this.#tools.map((tool) => tool.name);
  }

  /**
   * Another model of the same surface for the next turns (a route, a fallback): the tools and prompt stay, so the
   * conversation goes on as it is. A model that needs another surface needs another session.
   */
  setModel(model: Model<Api>, effort?: Effort | undefined): void {
    if (this.#running) throw new Error("setModel: a turn is running");
    this.#model = model;
    this.#effort = effort;
  }

  #billIdle(usage: KeepAliveUsage | undefined): void {
    if (usage === undefined) return;
    const cost = costOf(this.#model, { ...usage, totalTokens: tokensOf(usage), reasoning: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } as never, this.#loadout.prices);
    this.#idle = {
      requests: this.#idle.requests + 1, input: this.#idle.input + usage.input, cacheRead: this.#idle.cacheRead + usage.cacheRead,
      cacheWrite: this.#idle.cacheWrite + usage.cacheWrite, output: this.#idle.output + usage.output, reasoning: this.#idle.reasoning,
      costUsd: cost === undefined || this.#idle.costUsd === null ? null : this.#idle.costUsd + cost,
    };
  }

  /**
   * What a turn and a compaction share: one runs at a time, the host's abort and event sink, and a recorder that counts
   * every request, the pings since the last turn included. `end` gives it all back.
   */
  #begin(what: string, options: Pick<TurnOptions, "signal" | "onEvent">) {
    if (this.#closed) throw new Error(`${what}: the session is closed`);
    if (this.#running) throw new Error(`${what}: a turn is already running`);
    this.#running = true;
    this.#keepalive?.setIdle(false);
    const model = this.#model;
    const loadout = this.#loadout;
    const thinking: ThinkingLevel = this.#effort === undefined ? "off" : thinkingLevelFor(model, this.#effort);
    const reasoning = this.#effort === undefined || thinking === "off" ? undefined : thinking;
    const abort = new AbortController();
    const onExternalAbort = () => abort.abort(options.signal?.reason);
    if (options.signal?.aborted === true) abort.abort(options.signal.reason);
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const emit = (event: SessionEvent) => {
      try {
        options.onEvent?.(event);
      } catch {
        /* a host's handler never breaks the loop */
      }
    };
    this.#emit = emit;
    const recorder = new Recorder(undefined, model, loadout.prices);
    // Pings since the last turn are this turn's.
    const idle = this.#idle;
    this.#idle = { ...ZERO };
    if (idle.requests > 0) emit({ type: "side_usage", kind: "cache_keepalive", usage: idle });
    let sideRequests = 0;
    const side = (kind: string, message: AssistantMessage, latencyMs: number) => {
      sideRequests++;
      recorder.sideRequest(kind, message, latencyMs);
    };
    this.#sideSink = side;
    this.#pingSink = (usage, latencyMs, error) => {
      const message = pingMessage(model, usage, error);
      side("cache_keepalive", message, latencyMs);
      emit({ type: "side_usage", kind: "cache_keepalive", usage: usageOf([message], model, loadout) });
    };
    /** The effort of the next request, which a lever may move inside a turn. */
    const effort: { request: Effort | undefined } = { request: reasoning === undefined ? undefined : this.#effort };
    const wire = wireSetup(loadout.wire, model, this.#sessionId, () => effort.request);
    const keepalive = this.#keepalive;
    const streamFn: StreamFn = (requestModel, context, streamOptions) =>
      this.#options.stream(requestModel, context, { ...streamOptions, ...wire.streamOptions, ...(keepalive === undefined ? {} : { fetch: keepalive.fetch }) });
    return {
      model, loadout, thinking, reasoning, abort, emit, recorder, effort, wire, streamFn,
      request: {
        model: wire.model,
        ...(reasoning === undefined ? {} : { reasoning }),
        cacheRetention: loadout.wire.cache_retention,
        maxRetries: loadout.wire.max_retries,
        ...(wire.onPayload === undefined ? {} : { onPayload: wire.onPayload }),
        convertToLlm: toLlm,
      } satisfies SummaryConfig,
      usage: (): TurnUsage => addUsage(idle, {
        requests: recorder.usage.requests + sideRequests, input: recorder.usage.input_tokens, cacheRead: recorder.usage.cached_input_tokens,
        cacheWrite: recorder.usage.cache_write_tokens, output: recorder.usage.output_tokens, reasoning: recorder.usage.reasoning_tokens, costUsd: recorder.costUsd,
      }),
      end: () => {
        options.signal?.removeEventListener("abort", onExternalAbort);
        this.#pingSink = undefined;
        this.#sideSink = undefined;
        this.#emit = undefined;
        this.#running = false;
        this.#keepalive?.setIdle(true);
      },
    };
  }

  /**
   * Compacts the conversation now, whatever its size (a person's `/compact`): its summary, asked on the cached prefix,
   * takes its place, with the recent turns `compaction.keepRecentTurns` keeps. `stopReason` is `compacted`, `nothing`
   * (no answer to summarize yet), `aborted`, or `compaction_failed` with the error; short of `compacted` the
   * conversation is as it was.
   */
  async compact(options: CompactOptions = {}): Promise<TurnOutcome> {
    const turn = this.#begin("compact", options);
    const done = (status: TurnOutcome["status"], stopReason: string, error?: string): TurnOutcome =>
      ({ status, stopReason, ...(error === undefined ? {} : { error }), finalText: "", usage: turn.usage() });
    try {
      if (!this.#history.some((message) => message.role === "assistant")) return done("finished", "nothing");
      const compacted = await this.#compactNonSystem(
        this.#history, this.#head(), turn.abort.signal, turn.streamFn, turn.request, turn.recorder, turn.emit, { budgetExceeded: () => false },
        { kind: "asked", ...(options.instructions === undefined ? {} : { instructions: options.instructions }) },
      );
      if (turn.abort.signal.aborted) return done("stopped", "aborted");
      if ("failure" in compacted) return done("error", "compaction_failed", compacted.failure);
      this.#replaceHistory(compacted);
      // The last request is the summary's, on the prefix the conversation just left: nothing will read that cache again.
      this.#keepalive?.pause();
      return done("finished", "compacted");
    } catch (error) {
      return turn.abort.signal.aborted
        ? done("stopped", "aborted")
        : done("error", "harness_error", error instanceof Error ? error.message : String(error));
    } finally {
      turn.end();
    }
  }

  /** One user turn: the loop until the model's final answer (or a stop), on the conversation so far. */
  async runTurn(content: string | (TextContent | ImageContent)[], options: TurnOptions = {}): Promise<TurnOutcome> {
    const turn = this.#begin("runTurn", options);
    const { model, loadout, thinking, reasoning, abort, emit, recorder, effort, wire, streamFn } = turn;
    const first = this.#turns === 0;
    this.#turns++;
    let retries = 0;
    let levers: LeverState | undefined;
    let policy: Policy | undefined;
    let lastAnswer: AssistantMessage | undefined;
    const budgetStop = new Error("Turn budget reached before request");
    const finish = (status: TurnOutcome["status"], stopReason: string, error?: string): TurnOutcome => ({
      status, stopReason, ...(error === undefined ? {} : { error }), finalText: textOf([...this.#history].reverse().find((message) => message.role === "assistant")),
      usage: turn.usage(),
    });
    try {
      const budgets = mergeBudgets(loadout.policy.budgets, options.budgets ?? {});
      if (budgets.usd !== undefined && costOf(model, COST_PROBE_USAGE, loadout.prices) === undefined) {
        throw new Error(`budget: a USD budget needs a price for ${model.provider}/${model.id}; add it to the loadout's prices`);
      }
      const text = typeof content === "string" ? content : content.filter((part): part is TextContent => part.type === "text").map((part) => part.text).join("\n\n");
      levers = new LeverState({ loadout, budgets, recorder, env: this.env, model, thinking, task: text, signal: abort.signal, images: model.input.includes("image") });
      policy = new Policy(loadout, budgets, recorder, abort, levers.active ? levers : undefined);
      const orientation = first ? await levers.start() : undefined;
      const lead = first && loadout.context.env === "user" ? envBlock(this.env) : undefined;
      const parts: (TextContent | ImageContent)[] = typeof content === "string" ? [{ type: "text", text: content }] : [...content];
      const contextBlocks: string[] = [];
      if (options.systemContext?.trim()) contextBlocks.push(`<system_context>\n${options.systemContext.trim()}\n</system_context>`);
      if (options.developerContext?.trim()) contextBlocks.push(`<developer_context>\n${options.developerContext.trim()}\n</developer_context>`);
      if (options.interactionMode === "plan") {
        contextBlocks.push(
          "<interaction_mode name=\"plan\">\n" +
          "You are in Plan Mode. Explore the codebase read-only, use `ask_user_question` if key decisions are genuinely ambiguous, " +
          "track your research steps with `update_plan` if helpful, and finish by calling `propose_plan` with a clear, concrete Markdown implementation plan. " +
          "Do NOT modify repository files or run mutating commands while in Plan Mode.\n" +
          "</interaction_mode>",
        );
      }
      if (contextBlocks.length > 0) parts.unshift({ type: "text", text: contextBlocks.join("\n\n") });
      if (lead !== undefined) parts.unshift({ type: "text", text: lead });
      if (orientation !== undefined) parts.push({ type: "text", text: orientation });
      const merged = mergeText(parts);
      const prompt: AgentMessage = { role: "user", content: merged, timestamp: Date.now() };
      const hooks = this.#options.hooks;
      const config: AgentLoopConfig = {
        ...turn.request,
        sessionId: this.#sessionId,
        ...(loadout.wire.max_output_tokens === undefined ? {} : { maxTokens: loadout.wire.max_output_tokens }),
        toolExecution: loadout.policy.tool_execution,
        transformContext: async (messages, signal) => {
          const context = await this.#inLoop(messages, signal ?? abort.signal, streamFn, config, recorder, emit, policy!);
          // A summary can spend the remaining budget. Pi starts the next request as soon as this hook returns.
          if (policy!.budgetExceeded()) throw budgetStop;
          return context;
        },
        prepareRequest: (request) => {
          const next = levers!.requestLevel();
          recorder.requestStart(request.context.messages.length, next?.level, next?.reason);
          if (next === undefined) return undefined;
          effort.request = next.level === "off" ? undefined : next.level;
          return { thinkingLevel: next.level };
        },
        beforeToolCall: async (context, signal) => {
          const stopped = await policy!.beforeToolCall(context);
          if (stopped !== undefined) return stopped;
          const info: CallInfo = { id: context.toolCall.id, name: context.toolCall.name, args: context.args };
          const gated = await this.#gateBeforeCall?.(info, signal);
          if (gated !== undefined) return { block: true, reason: gated };
          const refused = await hooks?.beforeCall?.(info, signal);
          return refused === undefined ? undefined : { block: true, reason: refused };
        },
        afterToolCall: async (context, signal) => {
          const decided = await policy!.afterToolCall(context);
          if (hooks?.afterCall === undefined) return decided;
          const content = decided?.content ?? context.result.content;
          const textPart = content.map((part) => (part.type === "text" ? part.text : "")).join("");
          const note = await hooks.afterCall({ id: context.toolCall.id, name: context.toolCall.name, args: context.args }, { text: textPart, isError: context.isError });
          void signal;
          return note === undefined ? decided : { ...(decided ?? {}), content: [...content, { type: "text", text: `\n\n[hook] ${note}` }] };
        },
        finishTurn: policy.finishTurn,
        getFollowUpMessages: policy.getFollowUpMessages,
        getSteeringMessages: async () => (options.steering?.() ?? []).filter((item) => item.trim() !== "")
          .map((item) => ({ role: "user", content: [{ type: "text", text: item }], timestamp: Date.now() }) as AgentMessage),
      };
      const onEvent = (event: AgentEvent) => {
        if (event.type === "message_end") {
          this.#adding?.push(event.message);
          if (event.message.role === "assistant" && event.message.stopReason !== "error") lastAnswer = event.message;
        }
        recorder.onEvent(event);
        emit({ type: "pi", event });
      };
      // Before the turn: a conversation already past the line is compacted now, so the new message goes after the summary.
      if (!first) await this.#compactHistory(abort.signal, streamFn, config, recorder, emit, policy);
      const context = () => ({ messages: this.#withSystem(this.#history), tools: this.#tools });
      this.#adding = [];
      const added = await runAgentLoop([prompt], context(), config, onEvent, abort.signal, streamFn);
      this.#commit(added);
      const { attempts } = loadout.policy.retry;
      for (let streak = 0; ;) {
        const failed = this.#history.at(-1);
        if (failed?.role !== "assistant" || failed.stopReason !== "error" || !isRetryableAssistantError(failed)) break;
        if (streak >= attempts || policy.stopReason !== undefined || abort.signal.aborted || policy.budgetExceeded()) break;
        streak++;
        retries++;
        const delayMs = retryDelayMs(loadout.policy.retry, streak, failed.errorMessage);
        emit({ type: "retry", attempt: streak, of: attempts, delayMs, error: failed.errorMessage });
        if (!(await sleep(delayMs, abort.signal))) break;
        this.#history.pop(); // the failed response never reaches the model: the retry sends the failed request again
        this.#adding = [];
        const more = await runAgentLoopContinue(context(), config, onEvent, abort.signal, streamFn);
        if (more.some((message) => message.role === "assistant" && message.stopReason !== "error")) streak = 0;
        this.#commit(more);
      }
      await levers.close();
      const last = [...this.#history].reverse().find((message): message is AssistantMessage => message.role === "assistant");
      if (policy.stopReason !== undefined) return finish("stopped", policy.stopReason);
      if (last?.stopReason === "aborted" || abort.signal.aborted) return finish("stopped", "aborted");
      if (last?.stopReason === "error") {
        const transient = isRetryableAssistantError(last);
        return finish("error", transient ? "provider_unavailable" : "provider_error", `${last.errorMessage ?? "provider error"}${transient ? ` (after ${retries} retries)` : ""}`);
      }
      return finish("finished", "done");
    } catch (error) {
      if (error === budgetStop && policy?.stopReason !== undefined) {
        // The loop stopped before returning its messages. Commit the completed ones, including any compaction.
        this.#commit(this.#adding ?? []);
        this.#keepalive?.pause(); // No next request will replace the summary's old cache prefix.
        return { status: "stopped", stopReason: policy.stopReason, finalText: textOf(lastAnswer), usage: turn.usage() };
      }
      return finish(abort.signal.aborted ? "stopped" : "error", abort.signal.aborted ? "aborted" : "harness_error", error instanceof Error ? error.message : String(error));
    } finally {
      this.#adding = undefined;
      this.#pendingCompaction = undefined;
      this.#summarizeFrom = 0;
      policy?.dispose();
      await levers?.close().catch(() => undefined);
      turn.end();
    }
  }

  /** Stops background work: cells, processes, the keep-alive. MCP connections are the host's. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#keepalive?.close();
    await this.#disposeTools().catch(() => undefined);
    await this.env.close().catch(() => undefined);
  }

  /** Stops keeping the cache warm until the next turn (the conversation moved: a rollback, a fork, another model). */
  pauseKeepAlive(): void {
    this.#keepalive?.pause();
  }

  #withSystem(messages: AgentMessage[]): AgentMessage[] {
    return this.#system === undefined ? [...messages] : [this.#system, ...messages];
  }

  #withoutSystem(messages: AgentMessage[]): AgentMessage[] {
    return this.#system !== undefined && messages[0] === this.#system ? messages.slice(1) : messages.filter((message) => message.role !== "system");
  }

  /** Adds a loop's new messages, applying a compaction made inside the loop (the loop's own context never sees it). */
  #commit(added: AgentMessage[]): void {
    this.#history = this.#merged(added);
    this.#pendingCompaction = undefined;
    this.#adding = undefined;
  }

  #merged(added: AgentMessage[]): AgentMessage[] {
    const pending = this.#pendingCompaction;
    if (pending === undefined) return [...this.#history, ...added];
    // The loop's context was [system?, ...history, ...added]; the compaction replaced its first `upTo` messages.
    const full = [...this.#withSystem(this.#history), ...added];
    return this.#withoutSystem([...this.#head(), pending.summary, ...full.slice(pending.upTo)]);
  }

  /** A compaction made inside the running loop: its summary replaces the loop context's first `upTo` messages. */
  #pendingCompaction: { upTo: number; summary: AgentMessage } | undefined;
  /** After a summary failed in this turn: the size from which another is worth asking for. */
  #summarizeFrom = 0;
  /** Assistant messages preserved verbatim across a compaction: their `.usage` reflects the pre-compaction context. */
  readonly #preCompactionUsage = new WeakSet<AgentMessage>();

  #markPreCompaction(preserved: readonly AgentMessage[]): void {
    for (const message of preserved) {
      if (message.role === "assistant") this.#preCompactionUsage.add(message);
    }
  }

  /** Size of a context as the next request would send it: the last post-compaction response's usage, plus an estimate of what followed. */
  #sizeOf(messages: AgentMessage[]): number {
    const lastIndex = messages.findLastIndex((message) => message.role === "assistant" && !this.#preCompactionUsage.has(message));
    const last = messages[lastIndex] as AssistantMessage | undefined;
    const estimator = this.#options.compaction?.estimator ?? "bytes4";
    return (last === undefined ? 0 : tokensOf(last.usage)) + estimateMessageTokens(messages.slice(lastIndex + 1), estimator);
  }

  #compactionBounds(): { limit: number; reserve: number } {
    const triggerShare = this.#options.compaction?.triggerShare ?? this.#options.compactAt ?? 0.8;
    const maxTokens = this.#options.compaction?.maxTokens ?? this.#options.compactMaxTokens;
    const limit = compactionThreshold(this.#model, triggerShare, maxTokens);
    const reserve = Math.min(this.#model.maxTokens || 32_000, 32_000);
    return { limit, reserve };
  }

  #overLine(messages: AgentMessage[]): boolean {
    const { limit, reserve } = this.#compactionBounds();
    if (!(limit > 0) || !messages.some((message) => message.role === "assistant")) return false;
    return this.#sizeOf(messages) + reserve >= limit;
  }

  #selectCompactionSplit(
    nonSystem: readonly AgentMessage[],
    head: readonly AgentMessage[],
    limit: number,
    reserve: number,
  ): { toSummarize: AgentMessage[]; preserved: AgentMessage[] } {
    const keepRecentTurns = this.#options.compaction?.keepRecentTurns ?? 0;
    const candidates = compactionSplitCandidates(nonSystem, keepRecentTurns);
    const estimator = this.#options.compaction?.estimator ?? "bytes4";
    const targetBudget = limit - reserve;
    const tailMax = this.#options.compaction?.keepRecentTokens ?? Infinity;
    // The env block comes back after the summary, so it counts beside the head.
    const headTokens = estimateMessageTokens(head, estimator) + estimateTextTokens(this.#envText(), estimator);
    const summaryMargin = Math.min(1000, Math.max(0, Math.floor(targetBudget * 0.15)));
    for (const splitAt of candidates) {
      if (splitAt === nonSystem.length) return { toSummarize: [...nonSystem], preserved: [] };
      const preserved = nonSystem.slice(splitAt);
      const tail = estimateMessageTokens(preserved, estimator);
      if (tail <= tailMax && headTokens + summaryMargin + tail <= targetBudget / 2) {
        return { toSummarize: nonSystem.slice(0, splitAt), preserved };
      }
    }
    return { toSummarize: [...nonSystem], preserved: [] };
  }

  async #compactNonSystem(
    nonSystem: readonly AgentMessage[],
    head: readonly AgentMessage[],
    signal: AbortSignal,
    streamFn: StreamFn,
    config: SummaryConfig,
    recorder: Recorder,
    emit: (event: SessionEvent) => void,
    policy: Pick<Policy, "budgetExceeded">,
    cause: CompactionCause = { kind: "full" },
  ): Promise<{ summary: AgentMessage; preserved: AgentMessage[] } | { failure: string }> {
    const bounds = this.#compactionBounds();
    // Asked for with automatic compaction off, the tail only has to fit the window.
    const limit = bounds.limit > 0 ? bounds.limit : this.#model.contextWindow;
    const { reserve } = bounds;
    const { toSummarize, preserved } = this.#selectCompactionSplit(nonSystem, head, limit, reserve);
    const summary = await this.#summarize([...head, ...toSummarize], signal, streamFn, config, recorder, emit, cause, policy);
    if ("failure" in summary) return summary;
    if (preserved.length > 0) {
      const estimator = this.#options.compaction?.estimator ?? "bytes4";
      const actualSize = estimateMessageTokens([...head, summary.message, ...preserved], estimator);
      if (actualSize + reserve >= limit && !policy.budgetExceeded()) {
        const fullSummary = await this.#summarize([...head, ...nonSystem], signal, streamFn, config, recorder, emit, cause, policy);
        if (!("failure" in fullSummary)) return { summary: fullSummary.message, preserved: [] };
      }
    }
    return { summary: summary.message, preserved };
  }

  /**
   * The summary of a context (system included), asked on the same prefix (system, tools, every message, the request's
   * reasoning and wire rewrites) so it reads the cache, plus one instruction. A transient provider error is retried as a
   * turn's is. A failure leaves the conversation uncompacted. The env block (cwd, os) sat in the first message, which the
   * summary replaces, so it is written again after it.
   */
  async #summarize(
    messages: AgentMessage[], signal: AbortSignal, streamFn: StreamFn, config: SummaryConfig, recorder: Recorder, emit: (event: SessionEvent) => void,
    cause: CompactionCause, policy: Pick<Policy, "budgetExceeded">,
  ): Promise<{ message: AgentMessage } | { failure: string }> {
    const ask: AgentMessage = { role: "user", content: [{ type: "text", text: summaryRequest(cause) }], timestamp: Date.now() };
    const llm = await config.convertToLlm([...messages, ask]);
    const before = this.#sizeOf(messages);
    const { retry } = this.#loadout.policy;
    let reply: AssistantMessage;
    for (let attempt = 0; ; attempt++) {
      const started = performance.now();
      try {
        const stream = await streamFn(config.model, { messages: llm } as never, { // the tools are on the system message: named again here, they would be sent again
          ...(config.reasoning === undefined ? {} : { reasoning: config.reasoning }), sessionId: this.#sessionId, cacheRetention: config.cacheRetention,
          maxRetries: config.maxRetries, maxTokens: Math.min(this.#model.maxTokens || SUMMARY_MAX_TOKENS, SUMMARY_MAX_TOKENS), signal,
          ...(config.onPayload === undefined ? {} : { onPayload: config.onPayload }),
        } as never);
        reply = await (stream as unknown as { result(): Promise<AssistantMessage> }).result();
      } catch (error) {
        return { failure: error instanceof Error ? error.message : String(error) };
      }
      (this.#sideSink ?? ((kind, message, latency) => recorder.sideRequest(kind, message, latency)))("compaction", reply, performance.now() - started);
      emit({ type: "side_usage", kind: "compaction", usage: usageOf([reply], this.#model, this.#loadout) });
      if (reply.stopReason !== "error" || attempt >= retry.attempts || signal.aborted || policy.budgetExceeded() || !isRetryableAssistantError(reply)) break;
      const delayMs = retryDelayMs(retry, attempt + 1, reply.errorMessage);
      emit({ type: "retry", attempt: attempt + 1, of: retry.attempts, delayMs, error: reply.errorMessage });
      if (!(await sleep(delayMs, signal))) break;
    }
    const text = textOf(reply).trim();
    if (reply.stopReason === "error" || reply.stopReason === "aborted") return { failure: reply.errorMessage ?? reply.stopReason };
    // Cut at its output limit it lacks what comes last (what is open, the next steps): the conversation stays instead.
    if (reply.stopReason === "length") return { failure: "the summary was longer than its output limit" };
    if (text === "") return { failure: "the model answered with no summary" };
    emit({ type: "compacted", summaryTokens: reply.usage.output, before });
    const env = this.#envText() === "" ? [] : [this.#envText()];
    const next = cause.kind === "full" ? ["Continue from here."] : [];
    return { message: { role: "user", content: [{ type: "text", text: [SUMMARY_PREFIX, text, ...env, ...next].join("\n\n") }], timestamp: Date.now() } };
  }

  /** Between turns: a conversation past the line becomes its summary (plus optional preserved tail) before the next message. */
  async #compactHistory(
    signal: AbortSignal, streamFn: StreamFn, config: SummaryConfig, recorder: Recorder, emit: (event: SessionEvent) => void, policy: Policy,
  ): Promise<void> {
    if (policy.budgetExceeded()) return;
    const context = this.#withSystem(this.#history);
    if (!this.#overLine(context)) return;
    this.#replaceHistory(await this.#compactNonSystem(this.#history, this.#head(), signal, streamFn, config, recorder, emit, policy));
  }

  /** The env block (cwd, os) the first message opens with; empty on a loadout without one. */
  #envText(): string {
    return this.#loadout.context.env === "user" ? envBlock(this.env) : "";
  }

  #head(): AgentMessage[] {
    return this.#system === undefined ? [] : [this.#system];
  }

  #replaceHistory(compacted: { summary: AgentMessage; preserved: AgentMessage[] } | { failure: string }): void {
    if ("failure" in compacted) return;
    this.#markPreCompaction(compacted.preserved);
    this.#history = [compacted.summary, ...compacted.preserved];
  }

  /**
   * transformContext: the context each request of the loop is sent with. Once compacted, it is the summary plus what
   * came after it; past the line, the context so far becomes a summary now (preserving any configured recent tail that fits).
   */
  async #inLoop(
    messages: AgentMessage[], signal: AbortSignal, streamFn: StreamFn, config: AgentLoopConfig, recorder: Recorder, emit: (event: SessionEvent) => void, policy: Policy,
  ): Promise<AgentMessage[]> {
    const pending = this.#pendingCompaction;
    const head = this.#head();
    const current = pending === undefined ? messages : [...head, pending.summary, ...messages.slice(pending.upTo)];
    const size = this.#sizeOf(current);
    if (policy.budgetExceeded() || size < this.#summarizeFrom || !this.#overLine(current)) return current;
    const compacted = await this.#compactNonSystem(current.slice(head.length), head, signal, streamFn, config, recorder, emit, policy);
    if ("failure" in compacted) {
      this.#summarizeFrom = size * 1.1; // the same request would most likely fail again, so not before every step
      return current;
    }
    this.#summarizeFrom = 0;
    this.#markPreCompaction(compacted.preserved);
    // The loop keeps sending its full context; from now on its first (messages.length - preserved.length) entries are this summary.
    this.#pendingCompaction = { upTo: messages.length - compacted.preserved.length, summary: compacted.summary };
    return [...head, compacted.summary, ...compacted.preserved];
  }
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more characters]`);

/**
 * A conversation another surface (or another engine) left, as one this session can continue: the model's own roles
 * only, and every call of a tool this session does not declare (with its result) as text, since a provider refuses a
 * call to a tool it was not given. What the model said and saw stays; only the form of those calls changes. A call with
 * no result (its session ended while it ran) gets one that says its outcome is unknown.
 */
export function portableMessages(messages: readonly unknown[], declared: ReadonlySet<string>): AgentMessage[] {
  const foreign = new Map<string, string>();
  const out: AgentMessage[] = [];
  const open = new Map<string, string>();
  /** Results as text of the running batch: they follow its last tool result, which a provider wants right after the calls. */
  const asText: AgentMessage[] = [];
  const closeCalls = (timestamp: number) => {
    for (const [toolCallId, toolName] of open) {
      out.push({ role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: CUT_CALL }], isError: true, timestamp } as AgentMessage);
    }
    open.clear();
    out.push(...asText.splice(0));
  };
  for (const raw of messages) {
    const message = raw as AgentMessage & { content?: unknown; toolCallId?: unknown; isError?: unknown };
    if (message.role === "toolResult") open.delete(String(message.toolCallId));
    else closeCalls(message.timestamp ?? Date.now());
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const content = message.content.map((part) => {
        if (part.type !== "toolCall") return part;
        if (declared.has(String(part.name))) {
          if ((message as AssistantMessage).stopReason === "toolUse") open.set(String(part.id), String(part.name));
          return part;
        }
        foreign.set(String(part.id), String(part.name));
        return { type: "text" as const, text: `[called ${String(part.name)} ${clip(JSON.stringify(part.arguments ?? {}), 2_000)}]` };
      });
      out.push({ ...message, content });
      continue;
    }
    if (message.role === "toolResult") {
      const name = foreign.get(String(message.toolCallId));
      if (name === undefined) {
        out.push(message);
        continue;
      }
      const text = Array.isArray(message.content)
        ? (message.content as unknown as Record<string, unknown>[]).map((part) => (part.type === "text" ? String(part.text) : `[${String(part.type)}]`)).join("")
        : "";
      asText.push({ role: "user", content: [{ type: "text", text: `[${name} ${message.isError === true ? "failed" : "returned"}] ${clip(text, 4_000)}` }], timestamp: message.timestamp ?? Date.now() } as AgentMessage);
      continue;
    }
    if (message.role === "user" || message.role === "assistant") out.push(message);
  }
  closeCalls(Date.now());
  return out;
}

/** The result of a call whose session ended before it did: what the model must know before it makes the call again. */
const CUT_CALL = "Interrupted: the session ended while this ran, so its outcome is unknown. It may have taken effect or may still be running; check before you run it again.";

/** Adjacent text parts as one (the env block, the message, the orientation), images in place. */
function mergeText(parts: (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
  const out: (TextContent | ImageContent)[] = [];
  for (const part of parts) {
    const previous = out.at(-1);
    if (part.type === "text" && previous?.type === "text") out[out.length - 1] = { type: "text", text: `${previous.text}\n\n${part.text}` };
    else out.push(part);
  }
  return out;
}

function addUsage(a: TurnUsage, b: TurnUsage): TurnUsage {
  return {
    requests: a.requests + b.requests, input: a.input + b.input, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output, reasoning: a.reasoning + b.reasoning, costUsd: a.costUsd === null || b.costUsd === null ? null : a.costUsd + b.costUsd,
  };
}

function usageOf(messages: AssistantMessage[], model: Model<Api>, loadout: Loadout): TurnUsage {
  let total: TurnUsage = { ...ZERO };
  for (const message of messages) {
    const cost = costOf(model, message.usage, loadout.prices);
    total = addUsage(total, {
      requests: 1, input: message.usage.input, cacheRead: message.usage.cacheRead, cacheWrite: message.usage.cacheWrite, output: message.usage.output,
      reasoning: message.usage.reasoning ?? 0, costUsd: cost ?? null,
    });
  }
  return total;
}

/** A keep-alive ping as an assistant message with only usage (the recorder's side request). */
function pingMessage(model: Model<Api>, usage: KeepAliveUsage | undefined, error: string | undefined): AssistantMessage {
  const counted = usage ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { ...counted, totalTokens: tokensOf(counted), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: error === undefined ? "length" : "error", ...(error === undefined ? {} : { errorMessage: error }), timestamp: Date.now(),
  };
}
