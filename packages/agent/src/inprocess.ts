// Direct in-process Harness runner: runs @caveman-ai/harness HarnessSession
// directly in-process with zero external binary or daemon.
import { randomUUID } from "node:crypto";
import {
  appLoadoutFor,
  appLoadouts,
  HarnessSession,
  LocalEnv,
  resolveHarnessModel,
  type CompactionOptions,
  type ExecEnv,
  type GateConfig,
  type GateProvider,
  type GateRule,
  type HarnessModel,
  type HarnessStreamFn,
  type HarnessTool,
  type ProgramAsk,
  type ProgramSubagent,
  type ProgramSubagentResult,
  type SessionEvent as HarnessSessionEvent,
} from "@caveman-ai/harness";
import type { AgentDefinition } from "./agent.ts";
import { loadSkillTool, refuseLoadSkillClash, resolveSkills, skillsIndex } from "./skill.ts";
import { CavemanError, ZERO_USAGE, type SessionEvent, type StopReason, type Usage } from "./types.ts";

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
  /** Optional named execution hands exposed inside Code Mode (`hands.<name>.{bash, read, write, edit}`). */
  readonly hands?: Readonly<Record<string, ExecEnv>>;
  /** Optional side-call model handler exposed inside Code Mode as `ask(prompt, opts)`. */
  readonly programAsk?: ProgramAsk;
  /** Named child agents callable from Code Mode via `subagent(target, task, opts)`. */
  readonly subagents?: Readonly<Record<string, AgentDefinition>>;
  /** Shared USD budget cap enforced atomically across concurrent child subagent calls. */
  readonly subagentBudgetUsd?: number;
  /** Maximum recursive subagent nesting depth (default 2). */
  readonly subagentMaxDepth?: number;
  /** Fine-grained compaction controls (`triggerShare`, `maxTokens`, `keepRecentTurns`, `estimator`). */
  readonly compaction?: CompactionOptions;
  readonly onEvent?: (event: SessionEvent) => void;
}

interface SubagentLedger {
  spentUsd: number;
  reservedUsd: number;
  readonly maxBudgetUsd: number | undefined;
  readonly maxDepth: number;
}

function makeSubagentDispatcher(params: {
  readonly subagents: Readonly<Record<string, AgentDefinition>>;
  readonly cwd: string;
  readonly defaultModel: HarnessModel;
  readonly defaultStream: HarnessStreamFn;
  readonly resolveByName: boolean;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly gate?: GateConfig;
  readonly compaction?: CompactionOptions;
  readonly ledger: SubagentLedger;
  readonly depth: number;
}): ProgramSubagent {
  return async (target, task, opts): Promise<ProgramSubagentResult> => {
    const childDef = params.subagents[target];
    if (childDef === undefined) {
      throw new CavemanError("unknown_subagent", `unknown subagent ${JSON.stringify(target)}; registered: ${Object.keys(params.subagents).sort().join(", ") || "none"}`);
    }
    if (params.depth >= params.ledger.maxDepth) {
      throw new CavemanError("max_depth_exceeded", `subagent depth limit (${params.ledger.maxDepth}) reached while invoking ${JSON.stringify(target)}`);
    }
    const reserve = opts.maxCostUsd ?? 0;
    if (params.ledger.maxBudgetUsd !== undefined && params.ledger.spentUsd + params.ledger.reservedUsd + reserve > params.ledger.maxBudgetUsd) {
      throw new CavemanError(
        "budget_exceeded",
        `subagent budget exceeded: spent=$${params.ledger.spentUsd.toFixed(4)} reserved=$${params.ledger.reservedUsd.toFixed(4)} requested=$${reserve.toFixed(4)} max=$${params.ledger.maxBudgetUsd.toFixed(4)}`,
      );
    }
    params.ledger.reservedUsd += reserve;
    const childEnv = new LocalEnv({ cwd: params.cwd });
    const childSessionId = randomUUID();
    try {
      let childModel = params.defaultModel;
      let childStream = params.defaultStream;
      if (opts.model !== undefined && params.resolveByName) {
        const resolved = resolveHarnessModel(opts.model, {
          ...(params.apiKey === undefined ? {} : { apiKey: params.apiKey }),
          ...(params.baseUrl === undefined ? {} : { baseUrl: params.baseUrl }),
        });
        childModel = resolved.model;
        childStream = resolved.stream;
      }
      const childPresets = appLoadouts();
      const childLoadout = childDef.computer && childDef.computer !== "none" ? appLoadoutFor(childModel) : childPresets.general;
      const childSurface = inProcessSurface(childDef);
      const childGate: GateConfig | undefined =
        childSurface.gateRules.length > 0 || params.gate !== undefined
          ? {
              ...(params.gate ?? {}),
              rules: [...childSurface.gateRules, ...(params.gate?.rules ?? [])],
            }
          : undefined;
      const childSubagent = childLoadout.tools.program !== undefined
        ? makeSubagentDispatcher({ ...params, depth: params.depth + 1 })
        : undefined;
      const childSession = new HarnessSession({
        env: childEnv,
        loadout: childLoadout,
        model: childModel,
        stream: childStream,
        instructions: childSurface.instructions,
        tools: childSurface.tools,
        ...(childGate === undefined ? {} : { gate: childGate }),
        ...(childSubagent === undefined ? {} : { subagent: childSubagent }),
        ...(params.compaction === undefined ? {} : { compaction: params.compaction }),
      });
      try {
        const outcome = await childSession.runTurn(task, { signal: opts.signal });
        const costUsd = outcome.usage.costUsd ?? 0;
        params.ledger.spentUsd += costUsd;
        const text = outcome.finalText ?? "";
        let parsedJson: unknown;
        if (opts.json === true) {
          const body = text.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
          try {
            parsedJson = JSON.parse(body);
          } catch {
            throw new CavemanError("invalid_subagent_json", `subagent ${JSON.stringify(target)} did not return valid JSON: ${text.slice(0, 200)}`);
          }
        }
        return {
          sessionId: childSessionId,
          text,
          ...(opts.json === true ? { json: parsedJson } : {}),
          status: outcome.status,
          costUsd,
        };
      } finally {
        await childSession.close();
      }
    } finally {
      params.ledger.reservedUsd = Math.max(0, params.ledger.reservedUsd - reserve);
      await childEnv.close();
    }
  };
}

export interface InProcessRunResult {
  readonly text: string;
  readonly stop_reason: StopReason;
  readonly usage: Usage;
  readonly events: ReadonlyArray<SessionEvent>;
  readonly loadout: string;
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
  const hasCodeExtensions =
    Object.keys(options.hands ?? {}).length > 0 ||
    options.programAsk !== undefined ||
    Object.keys(options.subagents ?? {}).length > 0;
  const loadout =
    options.loadout === "claude"
      ? presets.claude
      : options.loadout === "gpt"
        ? presets.gpt
        : options.loadout === "code"
          ? presets.code
          : options.loadout === "general"
            ? presets.general
            : options.agent.computer && options.agent.computer !== "none"
              ? appLoadoutFor(model)
              : hasCodeExtensions
                ? presets.code
                : presets.general;

  // Before the env: an agent whose skills cannot be read does not start.
  const surface = inProcessSurface(options.agent);
  const env = new LocalEnv({ cwd });
  const events: Array<SessionEvent> = [];
  let seq = 0;
  const emit = (type: SessionEvent["type"], data: any) => {
    const ev = { seq: ++seq, type, created_at: new Date().toISOString(), data } as SessionEvent;
    events.push(ev);
    options.onEvent?.(ev);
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

  const subagentFn: ProgramSubagent | undefined =
    options.subagents !== undefined && Object.keys(options.subagents).length > 0
      ? makeSubagentDispatcher({
          subagents: options.subagents,
          cwd,
          defaultModel: model,
          defaultStream: stream,
          resolveByName: typeof options.model === "string" && options.stream === undefined,
          ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
          ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
          ...(gate === undefined ? {} : { gate }),
          ...(options.compaction === undefined ? {} : { compaction: options.compaction }),
          ledger: {
            spentUsd: 0,
            reservedUsd: 0,
            maxBudgetUsd: options.subagentBudgetUsd,
            maxDepth: Math.max(1, Math.floor(options.subagentMaxDepth ?? 2)),
          },
          depth: 0,
        })
      : undefined;

  const session = new HarnessSession({
    env,
    loadout,
    model,
    stream,
    instructions: surface.instructions,
    tools: surface.tools,
    ...(gate === undefined ? {} : { gate }),
    ...(options.hands === undefined ? {} : { hands: options.hands }),
    ...(options.programAsk === undefined ? {} : { programAsk: options.programAsk }),
    ...(subagentFn === undefined ? {} : { subagent: subagentFn }),
    ...(options.compaction === undefined ? {} : { compaction: options.compaction }),
  });

  emit("session.status", { status: "running", stop_reason: null, model: model.id });
  emit("user.message", { text: options.task, origin: "sdk" });

  try {
    const outcome = await session.runTurn(options.task, {
      onEvent: (ev: HarnessSessionEvent) => {
        if (ev.type === "pi") {
          const pe = ev.event;
          if (pe.type === "tool_execution_start") {
            emit("agent.tool_use", { id: String(pe.toolCallId ?? ""), name: String(pe.toolName ?? ""), input: pe.args ?? {} });
          } else if (pe.type === "tool_execution_end") {
            emit("agent.tool_result", { tool_use_id: String(pe.toolCallId ?? ""), is_error: Boolean(pe.isError), output: pe.result ?? "" });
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
    if (finalText) emit("agent.message", { text: finalText });
    const usage: Usage = {
      input_tokens: outcome.usage?.input ?? ZERO_USAGE.input_tokens,
      output_tokens: outcome.usage?.output ?? ZERO_USAGE.output_tokens,
      cache_read_tokens: outcome.usage?.cacheRead ?? ZERO_USAGE.cache_read_tokens,
      cost_usd: outcome.usage?.costUsd ?? ZERO_USAGE.cost_usd,
    };
    emit("session.usage", usage);
    const stopReason: StopReason = outcome.status === "error" ? "error" : outcome.status === "stopped" ? "interrupted" : "end_turn";
    emit("session.status", { status: "terminated", stop_reason: stopReason, model: model.id });
    return { text: finalText, stop_reason: stopReason, usage, events, loadout: loadout.name };
  } finally {
    await session.close();
    await env.close();
  }
}
