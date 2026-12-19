// Direct in-process Harness runner: runs @caveman-ai/harness HarnessSession
// directly in-process with zero external binary or daemon.
import {
  appLoadoutFor,
  appLoadouts,
  HarnessSession,
  LocalEnv,
  resolveHarnessModel,
  type GateConfig,
  type GateProvider,
  type GateRule,
  type HarnessModel,
  type HarnessStreamFn,
  type HarnessTool,
  type SessionEvent as HarnessSessionEvent,
} from "@caveman-ai/harness";
import type { AgentDefinition } from "./agent.ts";
import { LiveEventCoalescer } from "./coalescer.ts";
import { loadSkillTool, refuseLoadSkillClash, resolveSkills, skillsIndex } from "./skill.ts";
import {
  CavemanError,
  extractStreamingUiBlocks,
  ZERO_USAGE,
  type EphemeralDeltaEvent,
  type LiveSessionEvent,
  type SessionEvent,
  type StopReason,
  type Usage,
} from "./types.ts";

/** What an in-process run gives the model for an agent. */
export interface InProcessSurface {
  /** The session's instructions: the agent's, then its skills index when it has skills. */
  readonly instructions: string | undefined;
  /** The agent's own tools (run in this process), then load_skill when it has skills. */
  readonly tools: Array<HarnessTool>;
  /** The Gate rules its tools declare. */
  readonly gateRules: Array<GateRule>;
}

/**
 * What an in-process run gives the model for `agent`: its instructions, the tools it calls and the Gate rules those
 * tools declare. Both in-process hosts (runInProcess and createInProcessBackend) take them from here and nowhere
 * else. Skills add the skills index after the instructions and the load_skill tool after the agent's tools, from the
 * same files a build of the agent holds; an agent with no skills gets its instructions and tools exactly as declared.
 */
export function inProcessSurface(agent: AgentDefinition | undefined, options: { readonly disallowed?: ReadonlySet<string> } = {}): InProcessSurface {
  const customTools = (agent?.tools ?? [])
    .filter((t): t is Exclude<typeof t, string> => typeof t !== "string")
    .filter((t) => options.disallowed?.has(t.name) !== true);

  const tools: Array<HarnessTool> = customTools.map((t) => ({
    name: t.name,
    label: t.name,
    description: t.description,
    parameters: t.inputSchema as any,
    execute: async (_id: string, params: any) => {
      const res = await t.call(params);
      return { content: [{ type: "text" as const, text: res.content }], details: { isError: res.isError } };
    },
  }));

  const gateRules: Array<GateRule> = customTools
    .filter((t) => t.gate !== undefined)
    .map((t) => ({
      tool: t.name,
      ...(t.gate!.action === undefined ? {} : { action: t.gate!.action }),
      ...(t.gate!.risk === undefined ? {} : { risk: t.gate!.risk }),
      ...(t.gate!.summary === undefined
        ? {}
        : {
            summary: typeof t.gate!.summary === "function"
              ? (call) => (t.gate!.summary as (input: unknown) => string)(call.args)
              : t.gate!.summary,
          }),
      ...(t.gate!.when === undefined
        ? {}
        : { when: (call) => t.gate!.when!(call.args) }),
    }));

  const name = agent?.name ?? "agent";
  const skills = resolveSkills(agent?.skills, name);
  if (agent === undefined || skills.length === 0) return { instructions: agent?.instructions, tools, gateRules };
  refuseLoadSkillClash((agent.tools ?? []).flatMap((t) => (typeof t === "string" ? [] : [t.name])), name);
  return {
    instructions: `${agent.instructions.trim()}\n\n${skillsIndex(skills)}`,
    tools: [...tools, loadSkillTool(skills)],
    gateRules,
  };
}

export interface InProcessRunOptions {
  readonly agent: AgentDefinition;
  readonly task: string;
  readonly cwd?: string;
  /** Either a `"provider/model"` spec (e.g. `"anthropic/claude-sonnet-4-6"`) or a custom `HarnessModel`. */
  readonly model: string | HarnessModel;
  /** Required when passing a custom `HarnessModel`; resolved automatically for `"provider/model"` strings. */
  readonly stream?: HarnessStreamFn;
  /** Explicit API key override when `model` is a `"provider/model"` string. */
  readonly apiKey?: string;
  /** Optional provider base URL override when `model` is a `"provider/model"` string. */
  readonly baseUrl?: string;
  readonly loadout?: "general" | "code" | "claude" | "gpt";
  /** Caveman Gate configuration or provider overriding `agent.gate`. */
  readonly gate?: GateConfig;
  /** Shorthand to supply a GateProvider for gated tools declared on `agent`. */
  readonly gateProvider?: GateProvider;
  readonly onEvent?: (event: SessionEvent) => void;
  /** Receives live ephemeral streaming deltas (`agent.message.delta`, `agent.thinking.delta`, `agent.tool_use.delta`, `agent.tool_output.delta`, `agent.ui.block.delta`). */
  readonly onDelta?: (event: EphemeralDeltaEvent) => void;
  /** Receives both durable `SessionEvent` and ephemeral `EphemeralDeltaEvent` frames in strict causal order. */
  readonly onLiveEvent?: (event: LiveSessionEvent) => void;
  /** Optional coalescing window (ms) for ephemeral streaming deltas. Defaults to `0` (immediate). */
  readonly deltaWindowMs?: number;
  /** Optional AbortSignal to cancel the in-process run cleanly. */
  readonly signal?: AbortSignal;
}

export interface InProcessRunResult {
  readonly text: string;
  readonly stop_reason: StopReason;
  readonly usage: Usage;
  readonly events: ReadonlyArray<SessionEvent>;
  readonly loadout: string;
}

export interface InProcessStream extends AsyncIterable<LiveSessionEvent> {
  /** Resolves with the final run summary once the stream ends. */
  readonly result: Promise<InProcessRunResult>;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .join("");
}

/** Runs an AgentDefinition directly in-process on Harness (zero external binary). */
export async function runInProcess(options: InProcessRunOptions): Promise<InProcessRunResult> {
  const cwd = options.cwd ?? process.cwd();
  let model: HarnessModel;
  let stream: HarnessStreamFn;
  if (typeof options.model === "string") {
    const resolved = resolveHarnessModel(options.model, {
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    });
    model = resolved.model;
    stream = options.stream ?? resolved.stream;
  } else {
    if (options.stream === undefined) {
      throw new CavemanError(
        "stream_required",
        "runInProcess requires `stream` when `model` is an object; pass a \"provider/model\" string to resolve one automatically.",
      );
    }
    model = options.model;
    stream = options.stream;
  }

  const presets = appLoadouts();
  const loadout =
    options.loadout === "claude"
      ? presets.claude
      : options.loadout === "gpt"
        ? presets.gpt
        : options.loadout === "code"
          ? presets.code
          : options.agent.computer && options.agent.computer !== "none"
            ? appLoadoutFor(model)
            : presets.general;

  // Before the env: an agent whose skills cannot be read does not start.
  const surface = inProcessSurface(options.agent);
  const env = new LocalEnv({ cwd });
  const events: Array<SessionEvent> = [];
  let seq = 0;
  let deltaSeq = 0;
  const coalescer = new LiveEventCoalescer({
    windowMs: options.deltaWindowMs ?? 0,
    onEmit: (ev) => {
      if (ev.type.endsWith(".delta")) {
        options.onDelta?.(ev as EphemeralDeltaEvent);
      } else {
        options.onEvent?.(ev as SessionEvent);
      }
      options.onLiveEvent?.(ev);
    },
  });
  const emit = (type: SessionEvent["type"], data: any) => {
    const ev = { seq: ++seq, type, created_at: new Date().toISOString(), data } as SessionEvent;
    events.push(ev);
    coalescer.push(ev);
  };
  const emitDelta = (type: EphemeralDeltaEvent["type"], data: any) => {
    const ev = { seq: --deltaSeq, type, created_at: new Date().toISOString(), data } as EphemeralDeltaEvent;
    coalescer.push(ev);
  };

  const baseGate = options.agent.gate;
  const overrideGate = options.gate;
  const mergedRules: GateRule[] = [
    ...surface.gateRules,
    ...(baseGate?.rules ?? []),
    ...(overrideGate?.rules ?? []),
  ];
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

  const session = new HarnessSession({
    env,
    loadout,
    model,
    stream,
    instructions: surface.instructions,
    tools: surface.tools,
    ...(gate === undefined ? {} : { gate }),
  });

  emit("session.status", { status: "running", stop_reason: null, model: model.id });
  emit("user.message", { text: options.task, origin: "sdk" });

  let messageOrdinal = 0;
  let lastEmittedMessageText = "";
  const messageBuffers = new Map<string, string>();
  const lastUiSnapshots = new Map<string, string>();
  const toolOutputLengths = new Map<string, number>();

  const emitStreamingUiDiffs = (itemId: string, fullText: string) => {
    if (!fullText.includes("```") && !fullText.includes("~~~")) return;
    const blocks = extractStreamingUiBlocks(fullText, { streaming: true, idPrefix: itemId });
    for (const block of blocks) {
      const fingerprint = JSON.stringify(block);
      if (lastUiSnapshots.get(block.id) === fingerprint) continue;
      lastUiSnapshots.set(block.id, fingerprint);
      emitDelta("agent.ui.block.delta", block);
    }
  };

  try {
    const outcome = await session.runTurn(options.task, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onEvent: (ev: HarnessSessionEvent) => {
        if (ev.type === "pi") {
          const pe = ev.event as any;
          if (pe.type === "message_start" && pe.message?.role === "assistant") {
            messageOrdinal += 1;
          } else if (pe.type === "message_update") {
            const ame = pe.assistantMessageEvent as any;
            const contentIndex = typeof ame?.contentIndex === "number" ? ame.contentIndex : 0;
            const itemId = `m${messageOrdinal}:c${contentIndex}`;
            if (ame?.type === "text_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
              emitDelta("agent.message.delta", { item_id: itemId, delta: ame.delta });
              const next = (messageBuffers.get(itemId) ?? "") + ame.delta;
              messageBuffers.set(itemId, next);
              emitStreamingUiDiffs(itemId, next);
            } else if (ame?.type === "thinking_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
              emitDelta("agent.thinking.delta", { item_id: itemId, delta: ame.delta });
            } else if (ame?.type === "toolcall_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
              const partial = ame.partial?.content?.[contentIndex];
              const id = typeof partial?.id === "string" ? partial.id : `tc_${messageOrdinal}_${contentIndex}`;
              const name = typeof partial?.name === "string" ? partial.name : undefined;
              emitDelta("agent.tool_use.delta", { id, ...(name === undefined ? {} : { name }), delta: ame.delta });
            }
          } else if (pe.type === "message_end" && pe.message?.role === "assistant") {
            const msgStop = pe.message.stopReason;
            if (msgStop === "error" || msgStop === "aborted") {
              return;
            }
            const content = Array.isArray(pe.message.content) ? pe.message.content : [];
            const joinedParts: string[] = [];
            for (const [index, block] of content.entries()) {
              const itemId = `m${messageOrdinal}:c${index}`;
              if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim() !== "") {
                emit("agent.thinking", { item_id: itemId, text: block.thinking });
              } else if (block?.type === "text" && typeof block.text === "string") {
                joinedParts.push(block.text);
                if (block.text.trim() !== "") {
                  emit("agent.message", { item_id: itemId, text: block.text });
                  for (const uiBlock of extractStreamingUiBlocks(block.text, { streaming: false, idPrefix: itemId })) {
                    emit("agent.ui.block", uiBlock);
                  }
                }
              }
            }
            const joined = joinedParts.join("");
            if (joined.trim() !== "") lastEmittedMessageText = joined;
          } else if (pe.type === "tool_execution_start") {
            const id = String(pe.toolCallId ?? "");
            toolOutputLengths.set(id, 0);
            emit("agent.tool_use", { id, name: String(pe.toolName ?? ""), input: pe.args ?? {} });
          } else if (pe.type === "tool_execution_update") {
            const id = String(pe.toolCallId ?? "");
            const detailsDelta = typeof pe.partialResult?.details?.delta === "string" ? pe.partialResult.details.delta : undefined;
            if (detailsDelta && detailsDelta.length > 0) {
              emitDelta("agent.tool_output.delta", { tool_use_id: id, delta: detailsDelta });
              toolOutputLengths.set(id, (toolOutputLengths.get(id) ?? 0) + detailsDelta.length);
            } else {
              const full = contentText(pe.partialResult?.content);
              const prevLen = toolOutputLengths.get(id) ?? 0;
              if (full.length > prevLen) {
                emitDelta("agent.tool_output.delta", { tool_use_id: id, delta: full.slice(prevLen) });
                toolOutputLengths.set(id, full.length);
              }
            }
          } else if (pe.type === "tool_execution_end") {
            const id = String(pe.toolCallId ?? "");
            toolOutputLengths.delete(id);
            emit("agent.tool_result", { tool_use_id: id, is_error: Boolean(pe.isError), output: pe.result ?? "" });
          }
        } else if (ev.type === "gate_requested") {
          emit("gate.requested", {
            gate_id: ev.request.gateId,
            tool: ev.request.tool,
            action: ev.request.action,
            risk: ev.request.risk,
            summary: ev.request.summary,
            input: ev.request.input,
          });
        } else if (ev.type === "gate_decided") {
          emit("gate.decided", {
            gate_id: ev.decision.gateId,
            tool: ev.request.tool,
            status: ev.decision.status,
            ...(ev.decision.reason === undefined ? {} : { reason: ev.decision.reason }),
            ...(ev.decision.decidedBy === undefined ? {} : { decided_by: ev.decision.decidedBy }),
          });
        }
      },
    });
    const finalText = outcome.finalText ?? "";
    if (finalText && finalText !== lastEmittedMessageText) {
      emit("agent.message", { text: finalText });
      for (const uiBlock of extractStreamingUiBlocks(finalText, { streaming: false, idPrefix: `m${messageOrdinal}:final` })) {
        emit("agent.ui.block", uiBlock);
      }
    }
    const usage: Usage = {
      input_tokens: outcome.usage?.input ?? ZERO_USAGE.input_tokens,
      output_tokens: outcome.usage?.output ?? ZERO_USAGE.output_tokens,
      cache_read_tokens: outcome.usage?.cacheRead ?? ZERO_USAGE.cache_read_tokens,
      cost_usd: outcome.usage?.costUsd ?? ZERO_USAGE.cost_usd,
    };
    emit("session.usage", usage);
    const stopReason: StopReason = outcome.status === "error" ? "error" : outcome.status === "stopped" ? "interrupted" : "end_turn";
    emit("session.status", { status: "terminated", stop_reason: stopReason, model: model.id });
    coalescer.dispose();
    return { text: finalText, stop_reason: stopReason, usage, events, loadout: loadout.name };
  } finally {
    coalescer.dispose();
    await session.close();
    await env.close();
  }
}

/**
 * Streams an in-process agent run as an `AsyncIterable<LiveSessionEvent>`
 * yielding token deltas (`agent.message.delta`, `agent.thinking.delta`,
 * `agent.tool_use.delta`, `agent.tool_output.delta`, `agent.ui.block.delta`)
 * alongside durable `SessionEvent`s in strict causal order.
 */
export function streamInProcess(options: InProcessRunOptions): InProcessStream {
  const queue: LiveSessionEvent[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  let failure: unknown = undefined;
  let hasFailure = false;

  const notify = () => {
    const fn = wake;
    wake = null;
    fn?.();
  };

  const result = runInProcess({
    ...options,
    onLiveEvent: (ev) => {
      options.onLiveEvent?.(ev);
      queue.push(ev);
      notify();
    },
  }).then(
    (res) => {
      done = true;
      notify();
      return res;
    },
    (err) => {
      failure = err;
      hasFailure = true;
      done = true;
      notify();
      throw err;
    },
  );
  // Prevent unhandled rejection when caller consumes the async iterator instead of awaiting `.result`.
  result.catch(() => undefined);

  return {
    result,
    async *[Symbol.asyncIterator](): AsyncGenerator<LiveSessionEvent> {
      let idx = 0;
      for (;;) {
        while (idx < queue.length) {
          yield queue[idx++]!;
        }
        if (done) {
          if (hasFailure) throw failure;
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}
