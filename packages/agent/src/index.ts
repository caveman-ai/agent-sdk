export { Caveman, type Attempt, type CavemanOptions, type Check, type RunOptions, type RunResult, type SessionOptions } from "./caveman.ts";
export type { AutomationRunOptions, AutomationRunResult, AutomationStatus } from "./automations.ts";
export { agentFileText, type AgentDefinition, type Computer } from "./agent.ts";
export { skill, type Skill, type SkillDefinition } from "./skill.ts";
export { tool, type JsonSchemaObject, type Tool, type ToolGatePolicy, type ToolOptions } from "./tool.ts";
export { Session, type AskHandlers, type Decision, type SessionResult, type TurnResult } from "./session.ts";
export type { ModelEndpoint } from "./local.ts";
export {
  AGENT_BUILD_SCHEMA,
  compileAgentDefinition,
  compileAgentFolder,
  type AgentBuildFile,
  type AgentBuildManifest,
  type AgentBuildResult,
  type AgentBuildTool,
} from "./build.ts";
export {
  runInProcess,
  streamInProcess,
  type InProcessRunOptions,
  type InProcessRunResult,
  type InProcessStream,
} from "./inprocess.ts";
export { LiveEventCoalescer, type LiveEventCoalescerOptions } from "./coalescer.ts";
export {
  assertSafeThreadId,
  JsonlThreadStore,
  MemoryThreadStore,
  type CreateThreadInput,
  type JsonlThreadStoreOptions,
  type ThreadHistoryPage,
  type ThreadRecord,
  type ThreadSnapshotWindow,
  type ThreadStore,
  type UpdateThreadPatch,
} from "./thread-store.ts";
export {
  createCloudBackend,
  createInProcessBackend,
  createThreadRuntime,
  type BackendTurnContext,
  type BackendTurnOutcome,
  type CloudBackendOptions,
  type InProcessBackendOptions,
  type QueuedMessage,
  type SendMessageOptions,
  type SendMessageReceipt,
  type ThreadBackend,
  type ThreadRun,
  type ThreadRunInput,
  type ThreadRunOutcome,
  type ThreadRuntime,
  type ThreadRuntimeOptions,
} from "./thread-runtime.ts";
export { createAgUiBackend, type AgUiBackendOptions } from "./ag-ui-backend.ts";
export { createAgentServer, type AgentServer, type AgentServerOptions, type Caller } from "./server.ts";
export {
  appLoadoutFor,
  appLoadouts,
  createCloudGateProvider,
  createGateHook,
  createMemoryGateProvider,
  createParetoRouter,
  resolveHarnessModel,
  WorktreeEnv,
  type CloudGateProviderOptions,
  type GateConfig,
  type GateDecision,
  type GateProvider,
  type GateRequest,
  type GateRule,
  type GateTerminalStatus,
  type ModelTier,
  type ParetoCandidate,
  type ParetoDecision,
  type ParetoRouteInput,
  type ParetoRouter,
  type ParetoRouterOptions,
  type RemoteRouteScorer,
  type ResolveHarnessModelOptions,
  type WorktreeCheckpoint,
  type WorktreeEnvOptions,
} from "@caveman-ai/harness";
export { gateRulesForTools, toHarnessTool, type ToHarnessToolOptions } from "./harness.ts";
export {
  CavemanError,
  EPHEMERAL_EVENT_TYPES,
  extractStreamingUiBlocks,
  isEphemeralEvent,
  isUiComponentKind,
  isValidEventType,
  parseStreamingUiBlock,
  repairPartialJson,
  SESSION_EVENT_TYPE_RE,
  UI_COMPONENT_KINDS,
  uiBlockFallbackMarkdown,
  ZERO_USAGE,
  type ApprovalAsk,
  type Ask,
  type AskReply,
  type ClientTool,
  type EphemeralDeltaEvent,
  type GateRisk,
  type GateStatus,
  type HistoryMessage,
  type InteractionMode,
  type LiveSessionEvent,
  type ModelDescriptor,
  type ModelOptionDescriptor,
  type ModelOptionValue,
  type PlanProposedStatus,
  type PlanStep,
  type PlanStepStatus,
  type ProviderCapabilities,
  type QuestionAsk,
  type QuestionOption,
  type SensorSourceKind,
  type SensorSpec,
  type SessionEvent,
  type SessionStatus,
  type StopReason,
  type StructuredQuestion,
  type ToolAsk,
  type UiBlock,
  type UiBlockProps,
  type UiCalloutProps,
  type UiChartDatum,
  type UiChartProps,
  type UiChecklistItem,
  type UiChecklistProps,
  type UiComparisonProps,
  type UiComparisonRow,
  type UiComponentKind,
  type UiKvItem,
  type UiKvProps,
  type UiMetricItem,
  type UiMetricsProps,
  type UiTabItem,
  type UiTabsProps,
  type UiTone,
  type Usage,
  type UserEvent,
} from "./types.ts";

/** Ergonomic helper to define an agent with strong TypeScript inference. */
export const defineAgent = <T extends import("./agent.ts").AgentDefinition>(def: T): T => def;

/** Ergonomic helper to declare a Caveman Sensor for durable zero-compute waking. */
export const defineSensor = <T extends import("./types.ts").SensorSpec>(spec: T): T => spec;
