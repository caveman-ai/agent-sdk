// Direct in-process Harness runner: runs @caveman-ai/harness HarnessSession
// directly in-process with zero external binary or daemon.
import { randomUUID } from "node:crypto";
import {
  appLoadoutFor,
  appLoadouts,
  HarnessSession,
  LocalEnv,
  resolveHarnessModel,
  type Budgets,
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
  /** Optional named execution hands exposed inside Code Mode (`hands.<name>.{bash, read, write, edit}`). */
  readonly hands?: Readonly<Record<string, ExecEnv>>;
  /** Optional side-call model handler exposed inside Code Mode as `ask(prompt, opts)`. */
  readonly programAsk?: ProgramAsk;
  /** Named child agents callable from Code Mode via `subagent(target, task, opts)`. */
  readonly subagents?: Readonly<Record<string, AgentDefinition>>;
  /**
   * Shared USD budget cap enforced across child subagent calls. Each call reserves its
   * `maxCostUsd` (or the remaining shared budget when omitted) before dispatch and runs with
   * a USD turn budget; pass `maxCostUsd` on concurrent calls to partition the shared cap.
   */
  readonly subagentBudgetUsd?: number;
  /**
   * How many levels of subagents may run (default 1: children do the work themselves, on their model's own tool
   * surface). At 2 or more, a child that may still call subagents runs on a loadout with the `program` tool.
   */
  readonly subagentMaxDepth?: number;
  /** Fine-grained compaction controls (`triggerShare`, `maxTokens`, `keepRecentTurns`, `estimator`). */
  readonly compaction?: CompactionOptions;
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

/** An agent's loadout. Code Mode extensions need the program tool, which `app-gpt` and `app-general` do not have. */
function loadoutFor(agent: AgentDefinition, model: HarnessModel, extensions: boolean) {
  const presets = appLoadouts();
  if (agent.computer && agent.computer !== "none") return extensions ? presets.claude : appLoadoutFor(model);
  return extensions ? presets.code : presets.general;
}

/** The built-in tools that do the same work on the other surface. */
const EQUIVALENT_TOOLS: Readonly<Record<string, readonly string[]>> = {
  apply_patch: ["edit", "write"],
  edit: ["apply_patch"],
  write: ["apply_patch"],
  bash: ["exec_command", "write_stdin"],
  exec_command: ["bash"],
  write_stdin: ["bash"],
  exec: ["program", "bash", "edit", "write"],
  program: ["exec"],
};

const namesTool = (rule: GateRule, tool: string): boolean => {
  if (typeof rule.tool === "string") return rule.tool === tool;
  rule.tool.lastIndex = 0;
  return rule.tool.test(tool);
};

/**
 * A gate on the surface the agent runs on. A rule that names a built-in tool this loadout does not have also covers the
 * tools that do its work here. Rules that name such a tool themselves still speak first (the first match decides), at
 * the strictest risk any of them asks for; what they leave open, the covering rule asks. The tools' arguments differ, so
 * a covering rule carries neither the `when` nor the summary function of the one it stands for.
 */
function gateOn(loadout: { readonly tools: Readonly<Record<string, unknown>> }, gate: GateConfig | undefined): GateConfig | undefined {
  if (gate?.rules === undefined) return gate;
  const riskOf = (rule: GateRule) => rule.risk ?? gate.defaultRisk ?? "high";
  const covering = gate.rules.flatMap((rule): (GateRule & { tool: string })[] => {
    const elsewhere = Object.keys(EQUIVALENT_TOOLS).filter((tool) => !(tool in loadout.tools) && namesTool(rule, tool));
    const here = new Set(elsewhere.flatMap((tool) => EQUIVALENT_TOOLS[tool]!).filter((tool) => tool in loadout.tools && !namesTool(rule, tool)));
    return [...here].map((tool) => ({
      tool,
      risk: riskOf(rule),
      ...(rule.action === undefined ? {} : { action: rule.action }),
      ...(typeof rule.summary === "string" ? { summary: rule.summary } : {}),
    }));
  });
  if (covering.length === 0) return gate;
  // Ahead of a rule that names a covered tool, the same rule for that tool alone, at the strictest risk: a pattern's other tools keep theirs.
  const covered = [...new Set(covering.map((rule) => rule.tool))];
  const atStrictest = (rule: GateRule): GateRule[] => covered.filter((tool) => namesTool(rule, tool)).map((tool) => ({
    ...rule, tool, risk: covering.filter((cover) => cover.tool === tool).map(riskOf).reduce((left, right) => stricterRisk(left, right)!, riskOf(rule)),
  }));
  return { ...gate, rules: [...gate.rules, ...covering].flatMap((rule) => [...atStrictest(rule), rule]) };
}

interface SubagentLedger {
  spentUsd: number;
  reservedUsd: number;
  readonly externalSpent?: () => number;
  readonly maxBudgetUsd: number | undefined;
  readonly maxDepth: number;
}

function hasKnownModelPrice(model: HarnessModel): boolean {
  return (model.cost?.input ?? 0) > 0 || (model.cost?.output ?? 0) > 0;
}

function estimateAssistantUsageCost(model: HarnessModel, usage: unknown): number {
  const u = usage as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined;
  const cost = model.cost;
  if (u === undefined || cost === undefined) return 0;
  return (
    ((u.input ?? 0) * cost.input +
      (u.output ?? 0) * cost.output +
      (u.cacheRead ?? 0) * cost.cacheRead +
      (u.cacheWrite ?? 0) * cost.cacheWrite) /
    1_000_000
  );
}

const GATE_RISK_RANK: Readonly<Record<NonNullable<GateConfig["defaultRisk"]>, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function stricterRisk(
  left: GateConfig["defaultRisk"],
  right: GateConfig["defaultRisk"],
): GateConfig["defaultRisk"] {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return GATE_RISK_RANK[left] >= GATE_RISK_RANK[right] ? left : right;
}

function composeGateProviders(
  parentGate: GateConfig | undefined,
  childGate: GateConfig | undefined,
): GateProvider | undefined {
  const parentNeedsProvider =
    parentGate !== undefined && ((parentGate.rules?.length ?? 0) > 0 || parentGate.requireAll === true);
  // A fail-closed parent gate with no provider must remain fail-closed even if the child supplies a provider.
  if (parentNeedsProvider && parentGate.provider === undefined) return undefined;
  const parentProvider = parentGate?.provider;
  const childProvider = childGate?.provider;
  if (parentProvider === undefined) return childProvider;
  if (childProvider === undefined || childProvider === parentProvider) return parentProvider;
  return {
    async requestApproval(request, signal) {
      const parentDecision = await parentProvider.requestApproval(request, signal);
      if (parentDecision.status !== "approved") return parentDecision;
      const childRequest =
        request.idempotencyKey !== undefined
          ? { ...request, idempotencyKey: `${request.idempotencyKey}:child` }
          : request;
      return childProvider.requestApproval(childRequest, signal);
    },
  };
}

function mergeChildGate(
  surfaceRules: readonly GateRule[],
  childGate: GateConfig | undefined,
  parentGate: GateConfig | undefined,
): GateConfig | undefined {
  if (surfaceRules.length === 0 && childGate === undefined && parentGate === undefined) return undefined;
  // Parent rules come first so a child rule cannot downgrade a stricter parent rule's risk or action.
  const rules: GateRule[] = [
    ...(parentGate?.rules ?? []),
    ...surfaceRules,
    ...(childGate?.rules ?? []),
  ];
  const provider = composeGateProviders(parentGate, childGate);
  const requireAll = Boolean(childGate?.requireAll) || Boolean(parentGate?.requireAll);
  const defaultRisk = stricterRisk(parentGate?.defaultRisk, childGate?.defaultRisk);
  const timeoutMs =
    childGate?.timeoutMs !== undefined && parentGate?.timeoutMs !== undefined
      ? Math.min(childGate.timeoutMs, parentGate.timeoutMs)
      : (childGate?.timeoutMs ?? parentGate?.timeoutMs);
  const onRequest =
    childGate?.onRequest !== undefined && parentGate?.onRequest !== undefined
      ? (req: Parameters<NonNullable<GateConfig["onRequest"]>>[0]) => {
          parentGate.onRequest!(req);
          childGate.onRequest!(req);
        }
      : (parentGate?.onRequest ?? childGate?.onRequest);
  const onDecision =
    childGate?.onDecision !== undefined && parentGate?.onDecision !== undefined
      ? (
          req: Parameters<NonNullable<GateConfig["onDecision"]>>[0],
          dec: Parameters<NonNullable<GateConfig["onDecision"]>>[1],
        ) => {
          parentGate.onDecision!(req, dec);
          childGate.onDecision!(req, dec);
        }
      : (parentGate?.onDecision ?? childGate?.onDecision);
  const merged: GateConfig = {
    ...(parentGate ?? {}),
    ...(childGate ?? {}),
    ...(defaultRisk === undefined ? {} : { defaultRisk }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(onRequest === undefined ? {} : { onRequest }),
    ...(onDecision === undefined ? {} : { onDecision }),
    rules,
    requireAll,
  };
  if (provider === undefined) {
    const { provider: _drop, ...withoutProvider } = merged;
    return withoutProvider;
  }
  return { ...merged, provider };
}

export function resolveSubagentModel(params: {
  readonly requestedModel: string | undefined;
  readonly defaultModel: HarnessModel;
  readonly defaultStream: HarnessStreamFn;
  readonly resolveByName: boolean;
  readonly apiKey?: string;
  readonly baseUrl?: string;
}): { readonly model: HarnessModel; readonly stream: HarnessStreamFn } {
  const { requestedModel, defaultModel, defaultStream, resolveByName, apiKey, baseUrl } = params;
  if (requestedModel === undefined) return { model: defaultModel, stream: defaultStream };
  const defaultSpec = `${defaultModel.provider}/${defaultModel.id}`;
  if (requestedModel === defaultSpec || requestedModel === defaultModel.id) {
    return { model: defaultModel, stream: defaultStream };
  }
  if (!resolveByName) {
    throw new CavemanError(
      "unsupported_model_override",
      `subagent model override ${JSON.stringify(requestedModel)} requires a string model spec without a custom stream function`,
    );
  }
  const slash = requestedModel.indexOf("/");
  const requestedProvider = slash > 0 ? requestedModel.slice(0, slash) : "";
  const sameProvider = requestedProvider === defaultModel.provider;
  return resolveHarnessModel(requestedModel, {
    ...(sameProvider && apiKey !== undefined ? { apiKey } : {}),
    ...(sameProvider && baseUrl !== undefined ? { baseUrl } : {}),
  });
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
    let reserve = 0;
    let childMaxUsd: number | undefined;
    if (params.ledger.maxBudgetUsd !== undefined) {
      const committedSpent = params.ledger.spentUsd + (params.ledger.externalSpent?.() ?? 0);
      const remaining = params.ledger.maxBudgetUsd - (committedSpent + params.ledger.reservedUsd);
      if (opts.maxCostUsd === undefined) {
        if (remaining <= 0) {
          const hint = params.ledger.reservedUsd > 0 ? "; pass maxCostUsd to partition subagentBudgetUsd across concurrent calls" : "";
          throw new CavemanError(
            "budget_exceeded",
            `subagent budget exceeded: spent=$${committedSpent.toFixed(4)} reserved=$${params.ledger.reservedUsd.toFixed(4)} max=$${params.ledger.maxBudgetUsd.toFixed(4)}${hint}`,
          );
        }
        reserve = remaining;
        childMaxUsd = remaining;
      } else {
        if (opts.maxCostUsd > remaining) {
          throw new CavemanError(
            "budget_exceeded",
            `subagent budget exceeded: spent=$${committedSpent.toFixed(4)} reserved=$${params.ledger.reservedUsd.toFixed(4)} requested=$${opts.maxCostUsd.toFixed(4)} max=$${params.ledger.maxBudgetUsd.toFixed(4)}`,
          );
        }
        reserve = opts.maxCostUsd;
        childMaxUsd = opts.maxCostUsd;
      }
    } else if (opts.maxCostUsd !== undefined) {
      reserve = opts.maxCostUsd;
      childMaxUsd = opts.maxCostUsd;
    }
    params.ledger.reservedUsd += reserve;
    const childEnv = new LocalEnv({ cwd: params.cwd });
    const childSessionId = randomUUID();
    try {
      const resolvedChild = resolveSubagentModel({
        requestedModel: opts.model,
        defaultModel: params.defaultModel,
        defaultStream: params.defaultStream,
        resolveByName: params.resolveByName,
        ...(params.apiKey === undefined ? {} : { apiKey: params.apiKey }),
        ...(params.baseUrl === undefined ? {} : { baseUrl: params.baseUrl }),
      });
      const childModel = resolvedChild.model;
      const childStream = resolvedChild.stream;
      if (childMaxUsd !== undefined && !hasKnownModelPrice(childModel)) {
        throw new CavemanError(
          "unpriced_model",
          `subagent USD cap requires a known price for ${childModel.provider}/${childModel.id}`,
        );
      }
      const childNests = params.depth + 1 < params.ledger.maxDepth;
      const childLoadout = loadoutFor(childDef, childModel, childNests);
      const childSurface = inProcessSurface(childDef);
      const childGate = mergeChildGate(childSurface.gateRules, childDef.gate, params.gate);
      let childOwnObservedUsd = 0;
      const childLedger: SubagentLedger = childMaxUsd === undefined
        ? params.ledger
        : {
            spentUsd: 0,
            reservedUsd: 0,
            externalSpent: () => childOwnObservedUsd,
            maxBudgetUsd: childMaxUsd,
            maxDepth: params.ledger.maxDepth,
          };
      const childSubagent = childNests
        ? makeSubagentDispatcher({
            ...params,
            ...(childGate === undefined ? {} : { gate: childGate }),
            ledger: childLedger,
            depth: params.depth + 1,
          })
        : undefined;
      const childTurnAbort = new AbortController();
      const onParentAbort = () => childTurnAbort.abort(opts.signal.reason);
      if (opts.signal.aborted) childTurnAbort.abort(opts.signal.reason);
      opts.signal.addEventListener("abort", onParentAbort, { once: true });
      let treeBudgetStopped = false;
      const gatedChildStream: HarnessStreamFn = childMaxUsd === undefined
        ? childStream
        : (reqModel, reqContext, reqOpts) => {
            if (childOwnObservedUsd + childLedger.spentUsd + childLedger.reservedUsd >= childMaxUsd) {
              treeBudgetStopped = true;
              childTurnAbort.abort(new Error("budget_usd"));
              throw new Error("budget_usd");
            }
            return childStream(reqModel, reqContext, reqOpts);
          };
      const childSession = new HarnessSession({
        env: childEnv,
        loadout: childLoadout,
        model: childModel,
        stream: gatedChildStream,
        instructions: childSurface.instructions,
        tools: childSurface.tools,
        ...(childGate === undefined ? {} : { gate: gateOn(childLoadout, childGate)! }),
        ...(childSubagent === undefined ? {} : { subagent: childSubagent }),
        ...(params.compaction === undefined ? {} : { compaction: params.compaction }),
      });
      try {
        const childBudgets: Budgets | undefined =
          childMaxUsd === undefined && opts.maxTurns === undefined
            ? undefined
            : {
                ...(childMaxUsd === undefined ? {} : { usd: childMaxUsd }),
                ...(opts.maxTurns === undefined ? {} : { requests: opts.maxTurns }),
              };
        const outcome = await childSession.runTurn(task, {
          signal: childTurnAbort.signal,
          ...(childBudgets === undefined ? {} : { budgets: childBudgets }),
          onEvent: (ev: HarnessSessionEvent) => {
            if (ev.type === "pi" && ev.event.type === "message_end") {
              const msg = ev.event.message as { role?: string; usage?: unknown } | undefined;
              if (msg?.role === "assistant") {
                childOwnObservedUsd += estimateAssistantUsageCost(childModel, msg.usage);
              }
            } else if (ev.type === "side_usage" && ev.usage.costUsd !== null) {
              childOwnObservedUsd += ev.usage.costUsd;
            }
          },
        });
        if (childMaxUsd !== undefined && outcome.usage.costUsd === null) {
          // Charge the full reserved allowance fail-closed so unpriced execution never refunds its reservation.
          const charged = childLedger === params.ledger ? reserve : Math.max(reserve, childLedger.spentUsd);
          params.ledger.spentUsd += charged;
          throw new CavemanError(
            "unpriced_model",
            `subagent USD cap requires a known price for ${childModel.provider}/${childModel.id}`,
          );
        }
        const ownCostUsd = outcome.usage.costUsd ?? 0;
        const totalCostUsd = childLedger === params.ledger ? ownCostUsd : ownCostUsd + childLedger.spentUsd;
        params.ledger.spentUsd += totalCostUsd;
        const effectiveStopReason = treeBudgetStopped ? "budget_usd" : outcome.stopReason;
        const text = outcome.finalText ?? "";
        let parsedJson: unknown;
        let hasParsedJson = false;
        if (opts.json === true) {
          const body = text.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
          if (outcome.status === "finished") {
            try {
              parsedJson = JSON.parse(body);
              hasParsedJson = true;
            } catch {
              throw new CavemanError("invalid_subagent_json", `subagent ${JSON.stringify(target)} did not return valid JSON: ${text.slice(0, 200)}`);
            }
          } else if (body !== "") {
            try {
              parsedJson = JSON.parse(body);
              hasParsedJson = true;
            } catch {
              /* child stopped before producing JSON; return status and stopReason intact */
            }
          }
        }
        return {
          sessionId: childSessionId,
          text,
          ...(hasParsedJson ? { json: parsedJson } : {}),
          status: outcome.status,
          stopReason: effectiveStopReason,
          costUsd: totalCostUsd,
        };
      } finally {
        opts.signal.removeEventListener("abort", onParentAbort);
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
            : loadoutFor(options.agent, model, hasCodeExtensions);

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
            maxDepth: Math.max(1, Math.floor(options.subagentMaxDepth ?? 1)),
          },
          depth: 0,
        })
      : undefined;

  let session: HarnessSession;
  try {
    session = new HarnessSession({
      env,
      loadout,
      model,
      stream,
      instructions: surface.instructions,
      tools: surface.tools,
      ...(gate === undefined ? {} : { gate: gateOn(loadout, gate)! }),
      ...(options.hands === undefined ? {} : { hands: options.hands }),
      ...(options.programAsk === undefined ? {} : { programAsk: options.programAsk }),
      ...(subagentFn === undefined ? {} : { subagent: subagentFn }),
      ...(options.compaction === undefined ? {} : { compaction: options.compaction }),
    });
  } catch (error) {
    await env.close();
    throw error;
  }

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
