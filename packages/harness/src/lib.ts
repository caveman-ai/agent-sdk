/**
 * `@caveman-ai/harness` as a library (dist/lib.mjs): what a host needs to run the harness inside its own app. The CLI
 * (src/cli.ts) is the benchmark's entry; this is the product's. One bundle, its Pi packages inside: a host on another
 * pi-ai passes its own `streamSimple`, which only has to speak pi-ai's event stream.
 */
export { compactionThreshold, HarnessSession, isCompactionSummary, portableMessages } from "./session.ts";
export type { CallInfo, CompactionOptions, CompactOptions, HarnessSessionOptions, NestedCall, SessionEvent, SessionHooks, TurnOptions, TurnOutcome, TurnUsage } from "./session.ts";
export type { Budgets } from "./policy.ts";
export type { ProgramAsk, ProgramAskOptions, ProgramExtras, ProgramSubagent, ProgramSubagentOptions, ProgramSubagentResult } from "./tools/program.ts";
export { estimateTokens, type TokenEstimate } from "./tools/tokens.ts";
export { createPlanningTools } from "./tools/planning.ts";
export type {
  PlanStep,
  PlanStepStatus,
  PlanUpdateInput,
  PlanningHooks,
  ProposedPlanInput,
  SubagentRequest,
  SubagentResult,
  UserQuestion,
  UserQuestionAnswer,
  UserQuestionOption,
} from "./tools/planning.ts";
export { createCloudGateProvider, createGateHook, createMemoryGateProvider } from "./gate.ts";
export type { CloudGateProviderOptions, GateConfig, GateDecision, GateProvider, GateRequest, GateRisk, GateRule, GateStatus, GateTerminalStatus } from "./gate.ts";
export { APP_CLAUDE_LOADOUT, APP_CODE_LOADOUT, APP_GENERAL_LOADOUT, APP_GPT_LOADOUT, appLoadoutFor, appLoadouts, usesExecSurface } from "./app-loadouts.ts";
export { normalizeLoadout, loadoutHash, type Loadout } from "./loadout.ts";
export { LocalEnv, type BackgroundCommand, type LocalEnvOptions } from "./env/local.ts";
export { CommandOutput } from "./env/output.ts";
/** An isolated git worktree ExecEnv with non-destructive checkpoints and deterministic rollback. */
export { WorktreeEnv, type WorktreeCheckpoint, type WorktreeEnvOptions } from "./env/worktree.ts";
/** A running container through `docker exec` (benchmarks: the connector suite's no-network task containers). */
export { DockerEnv, type DockerEnvOptions } from "./env/docker.ts";
/** A Caveman sandbox through the public sandbox API (`@caveman-ai/sdk/sandboxes`): Cloud's tier linux. */
export { SandboxEnv, type SandboxEnvOptions, type SandboxEvent } from "./env/sandbox.ts";
export type { DirEntry, ExecEnv, ExecOptions, ExecResult, FileStat, ReadRange } from "./env/types.ts";
export {
  createParetoRouter,
  type ModelTier,
  type ParetoCandidate,
  type ParetoDecision,
  type ParetoRouteInput,
  type ParetoRouter,
  type ParetoRouterOptions,
  type RemoteRouteScorer,
} from "./router.ts";
export { connectMcp, mcpContent, mcpDirectTools, type ConnectMcpOptions, type McpServerConfig, type McpSession, type McpToolHandle } from "./mcp.ts";
export { EFFORTS, type Effort } from "./models.ts";
import { resolveModel, type ModelOptions } from "./models.ts";

export interface ResolveHarnessModelOptions {
  apiKey?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
}

/**
 * Resolve a `"provider/model"` spec (`anthropic/...` or `openai/...`) from the
 * bundled Pi catalog into `{ model, stream }` ready for `new HarnessSession(...)`
 * or `runInProcess(...)`. Fails closed when the model is unknown or the key is empty.
 */
export function resolveHarnessModel(spec: string, options: ResolveHarnessModelOptions = {}) {
  const slash = spec.indexOf("/");
  const provider = slash > 0 ? spec.slice(0, slash) : "";
  const modelOpts: ModelOptions = {
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    ...(options.apiKeyEnv === undefined ? {} : { apiKeyEnv: options.apiKeyEnv }),
    ...(options.baseUrl === undefined
      ? {}
      : provider === "openai"
        ? { openaiBaseUrl: options.baseUrl }
        : { anthropicBaseUrl: options.baseUrl }),
  };
  const resolved = resolveModel(spec, modelOpts);
  return {
    model: resolved.model,
    stream: (model: any, context: any, opts?: any) =>
      resolved.models.streamSimple(model, context, { ...opts, apiKey: resolved.apiKey() }),
  };
}
