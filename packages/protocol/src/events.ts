// The session schema both hosts share: what goes in (the `user.*` events) and what comes out (the public events).
// Wire objects keep their wire names. Durable `SessionEvent` frames are safe to persist in append-only journals and
// remote event stores; `EphemeralDeltaEvent` frames carry high-frequency live streaming chunks meant to be coalesced
// on the live transport edge rather than stored per-token.

import type { UiBlock } from "./ui.js";

export type SessionStatus = "starting" | "running" | "requires_action" | "idle" | "terminated";
export type StopReason = "end_turn" | "requires_action" | "budget_reached" | "error" | "interrupted";
export type InteractionMode = "default" | "plan";

/** Cumulative for a session. `cost_usd` is measured from the provider's own usage at list prices. */
export interface Usage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  /** Prompt tokens written to a cache, when the provider reports them. `input_tokens` counts neither cache part. */
  readonly cache_write_tokens?: number;
  readonly cost_usd: number;
}

export const ZERO_USAGE: Usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_usd: 0 };

/** One option in a structured interactive question. */
export interface QuestionOption {
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

/** A rich structured interactive question presented to the user. */
export interface StructuredQuestion {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly options?: ReadonlyArray<QuestionOption>;
  readonly multi_select?: boolean;
  readonly allow_custom?: boolean;
}

/** One step in an agent's live work plan. */
export type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanStep {
  readonly step: string;
  readonly status: PlanStepStatus;
}

/** Lifecycle status of an architectural plan proposal awaiting user sign-off. */
export type PlanProposedStatus = "pending" | "approved" | "revising" | "implementing" | "rejected";

/** Capabilities advertised by a thread backend or model provider. */
export interface ProviderCapabilities {
  readonly streaming_deltas: boolean;
  readonly streaming_tool_output: boolean;
  readonly streaming_ui_blocks?: boolean;
  readonly plan_mode: boolean;
  readonly structured_plans: boolean;
  readonly structured_questions: boolean;
  readonly subagents: boolean;
  readonly steering: boolean;
  readonly checkpoints: boolean;
  readonly cloud_hosted: boolean;
  /** Takes tools its caller runs. */
  readonly client_tools?: boolean;
}

/** One selectable value for a model option (e.g. reasoning effort or thinking mode). */
export interface ModelOptionValue {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

/** Descriptor for a configurable per-model trait or option. */
export interface ModelOptionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly kind: "enum" | "boolean";
  readonly values?: ReadonlyArray<ModelOptionValue>;
  readonly default_value?: string | boolean;
}

/** Descriptor for an available model advertised to workstation clients. */
export interface ModelDescriptor {
  readonly id: string;
  readonly provider: string;
  readonly label: string;
  readonly tier?: "fast" | "balanced" | "frontier";
  readonly context_window?: number;
  readonly options?: ReadonlyArray<ModelOptionDescriptor>;
}

/** The agent called a tool the caller declared; the caller's handler answers it. */
export interface ToolAsk {
  readonly ask_id: string;
  readonly kind: "tool";
  readonly name: string;
  readonly input: unknown;
  /** The `agent.tool_use` this ask answers, when the host shows the call as one. */
  readonly tool_use_id?: string;
  /** The input was too large for the host to carry whole and arrived cut, or without it: its handler does not run. */
  readonly truncated?: boolean;
}

/** The agent wants to do something its access asks about first. */
export interface ApprovalAsk {
  readonly ask_id: string;
  readonly kind: "approval";
  readonly question?: string;
  readonly name?: string;
  readonly input?: unknown;
  readonly options?: ReadonlyArray<string>;
  /** The `agent.tool_use` waiting on this approval; absent when the call is nested inside another tool. */
  readonly tool_use_id?: string;
  /** When the host stops waiting and refuses the call. */
  readonly expires_at?: string;
}

/** The agent asked one or more questions. */
export interface QuestionAsk {
  readonly ask_id: string;
  readonly kind: "question";
  readonly question: string;
  readonly options?: ReadonlyArray<string>;
  /** Rich multi-question payload with option descriptions, recommendations, and multi-select flags. */
  readonly questions?: ReadonlyArray<StructuredQuestion>;
  /** The `agent.tool_use` that asked, when the host shows it as one. */
  readonly tool_use_id?: string;
}

/** A tool the caller runs: the agent calls it, the turn parks on a `ToolAsk`, and a `user.tool_result` answers it. */
export interface ClientTool {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Readonly<Record<string, unknown>>;
}

/** One text message of a conversation's history. */
export interface HistoryMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export type Ask = ToolAsk | ApprovalAsk | QuestionAsk;

interface Event<T extends string, D> {
  readonly seq: number;
  readonly type: T;
  readonly created_at: string;
  readonly data: D;
}

export type GateRisk = "low" | "medium" | "high" | "critical";
export type GateStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export type SensorSourceKind =
  | "http_poll"
  | "webhook"
  | "rss"
  | "github"
  | "slack"
  | "linear"
  | "gmail"
  | "drive"
  | "room";

/** Declarative Caveman Sensor specification attached to an agent or durable park. */
export interface SensorSpec {
  readonly id?: string;
  readonly name: string;
  readonly kind: SensorSourceKind;
  readonly url?: string;
  readonly interval?: string;
  readonly filter?: string;
  readonly match?: Readonly<Record<string, unknown>>;
}

/** Canonical regex for valid dotted lowercase session event type names. */
export const SESSION_EVENT_TYPE_RE = /^[a-z][a-z_]*(\.[a-z][a-z_]*)*$/;

/** Validates that an event type conforms to the wire naming rules (dotted lowercase, <= 64 chars). */
export function isValidEventType(type: string): boolean {
  return type.length > 0 && type.length <= 64 && SESSION_EVENT_TYPE_RE.test(type);
}

/** A durable public session event. New types may appear; code that switches on `type` should ignore ones it doesn't know. */
export type SessionEvent =
  | Event<"session.status", { readonly status: SessionStatus; readonly stop_reason: StopReason | null; readonly model?: string }>
  /** `input_id`: one of the caller's own messages, by the id its host took it under. */
  | Event<"user.message", { readonly text: string; readonly origin: string; readonly input_id?: string }>
  | Event<"agent.message", { readonly text: string; readonly turn_id?: string; readonly item_id?: string }>
  | Event<"agent.thinking", { readonly text: string; readonly turn_id?: string; readonly item_id?: string }>
  | Event<"agent.ui.block", UiBlock & { readonly turn_id?: string }>
  | Event<"agent.tool_use", { readonly id: string; readonly name: string; readonly input: unknown; readonly truncated?: boolean; readonly turn_id?: string }>
  | Event<"agent.tool_result", { readonly tool_use_id: string; readonly is_error: boolean; readonly output: unknown; readonly truncated?: boolean; readonly turn_id?: string }>
  | Event<"requires_action", Ask>
  /** An open ask closed: the caller answered it, it expired, or its turn stopped. */
  | Event<"action.resolved", { readonly ask_id: string; readonly by: "caller" | "expired" | "cancelled" }>
  | Event<"gate.requested", { readonly gate_id: string; readonly tool: string; readonly action: string; readonly risk?: GateRisk; readonly summary?: string; readonly input?: unknown }>
  | Event<"gate.decided", { readonly gate_id: string; readonly tool: string; readonly status: Exclude<GateStatus, "pending">; readonly reason?: string; readonly decided_by?: string }>
  | Event<"sensor.parked", { readonly sensor_ids: ReadonlyArray<string>; readonly reason?: string; readonly exit_code: 5 }>
  | Event<"sensor.triggered", { readonly sensor_id: string; readonly event_id?: string; readonly payload?: unknown }>
  | Event<"agent.subagent", { readonly workspace_id: string | null; readonly thread_id?: string; readonly title: string; readonly status: string; readonly summary?: string }>
  | Event<"plan.updated", { readonly explanation?: string; readonly steps: ReadonlyArray<PlanStep>; readonly turn_id?: string }>
  | Event<"plan.proposed", { readonly plan_id: string; readonly title?: string; readonly plan: string; readonly status: PlanProposedStatus; readonly turn_id?: string }>
  | Event<"turn.queued", { readonly input_id: string; readonly text: string; readonly mode: "follow_up" | "steer" }>
  | Event<"turn.started", { readonly turn_id: string; readonly input_id?: string; readonly model?: string; readonly interaction_mode?: InteractionMode }>
  | Event<"turn.terminal", { readonly turn_id: string; readonly stop_reason: StopReason; readonly usage?: Usage }>
  | Event<"checkpoint.created", { readonly checkpoint_id: string; readonly turn_id?: string; readonly ref: string; readonly label?: string }>
  | Event<"thread.rolled_back", { readonly checkpoint_id: string; readonly turn_id?: string }>
  /** The caller's own history now stands for everything before this event: a first import, or an earlier message edited. */
  | Event<"thread.history_replaced", { readonly messages: ReadonlyArray<HistoryMessage> }>
  | Event<"thread.forked", { readonly source_thread_id: string; readonly source_turn_id?: string }>
  | Event<"session.usage", Usage>
  | Event<"session.output", { readonly file_id: string; readonly path: string; readonly bytes: number }>
  /** `input_id`: the host refused that one message of the caller's, which runs in no turn. */
  | Event<"session.error", { readonly code: string; readonly message: string; readonly input_id?: string }>
  | Event<"pull_request", { readonly url: string; readonly state: string }>
  | Event<"automation.step", Readonly<Record<string, unknown>>>;

/**
 * High-frequency live streaming delta events. These are coalesced on the live transport edge (e.g. 50ms batches)
 * and deliberately excluded from durable append-only event journals so token/stdout streaming never explodes storage.
 */
export type EphemeralDeltaEvent =
  | Event<"agent.message.delta", { readonly delta: string; readonly turn_id?: string; readonly item_id?: string }>
  | Event<"agent.thinking.delta", { readonly delta: string; readonly turn_id?: string; readonly item_id?: string }>
  | Event<"agent.tool_use.delta", { readonly id: string; readonly name?: string; readonly delta: string; readonly turn_id?: string }>
  | Event<"agent.tool_output.delta", { readonly tool_use_id: string; readonly delta: string; readonly stream?: "stdout" | "stderr" | "combined" }>
  | Event<"agent.ui.block.delta", UiBlock & { readonly turn_id?: string }>
  | Event<"plan.delta", { readonly plan_id: string; readonly delta: string }>;

/** Union of durable session events and ephemeral live streaming deltas. */
export type LiveSessionEvent = SessionEvent | EphemeralDeltaEvent;

/** Set of ephemeral delta event types that must be coalesced on live streams rather than persisted per chunk. */
export const EPHEMERAL_EVENT_TYPES: ReadonlySet<EphemeralDeltaEvent["type"]> = new Set([
  "agent.message.delta",
  "agent.thinking.delta",
  "agent.tool_use.delta",
  "agent.tool_output.delta",
  "agent.ui.block.delta",
  "plan.delta",
]);

/** Type guard distinguishing ephemeral streaming delta frames from durable session events. */
export function isEphemeralEvent(event: { readonly type: string }): event is EphemeralDeltaEvent {
  return EPHEMERAL_EVENT_TYPES.has(event.type as EphemeralDeltaEvent["type"]);
}

/** What a caller sends into a running session (CONTRACT §3.3, less the HTTP-only `request_id`). */
export type UserEvent =
  | { readonly type: "user.message"; readonly text: string }
  | { readonly type: "user.steer"; readonly text: string; readonly input_id?: string }
  | { readonly type: "user.interrupt" }
  | { readonly type: "user.approval"; readonly ask_id: string; readonly decision: "allow" | "deny"; readonly message?: string }
  | {
      readonly type: "user.answer";
      readonly ask_id: string;
      readonly text: string;
      readonly answers?: Readonly<Record<string, string | ReadonlyArray<string>>>;
    }
  | {
      readonly type: "user.plan_decision";
      readonly plan_id: string;
      readonly decision: "approve" | "revise" | "reject";
      readonly feedback?: string;
    }
  | { readonly type: "user.tool_result"; readonly ask_id: string; readonly content: string; readonly is_error: boolean };

/** An answer to one open ask. */
export type AskReply = Extract<UserEvent, { readonly ask_id: string }>;

/** A failure the SDK reports, with a stable code. */
export class CavemanError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CavemanError";
    this.code = code;
  }
}
