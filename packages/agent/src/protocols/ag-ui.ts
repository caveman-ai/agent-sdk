// AG-UI 1.0 (https://docs.ag-ui.com/spec/1.0) over HTTP + SSE: a POST carries a RunAgentInput, the response streams the
// run. CopilotKit, assistant-ui, TanStack AI and every other AG-UI client drive a Caveman agent through this.

import { objectSchema } from "../client-tools.ts";
import type { ThreadRunInput, ThreadRunOutcome } from "../thread-runtime.ts";
import { CavemanError, type Ask, type AskReply, type ClientTool, type HistoryMessage, type LiveSessionEvent, type SessionEvent, type Usage } from "../types.ts";
import { createPartAssembler, type RunPart } from "./parts.ts";
import { encodeRun, failureOf, invalid, isRecord, runSignal, sse, textOf, type AgentProtocol, type RunEncoder } from "./protocol.ts";
import { approvalReply, askCallId, askMessage, declined, lateReply, questionReply, questionSchema, toolReply } from "./replies.ts";

export const AG_UI_VERSION = "1.0";

export interface AgUiEvent {
  readonly type: string;
  readonly [field: string]: unknown;
}

export interface AgUiOptions {
  /** Where the endpoint lives under the server's base path. Default `/ag-ui`. */
  readonly path?: string;
}

/** Serves the agent as an AG-UI endpoint. */
export function agUi(options: AgUiOptions = {}): AgentProtocol {
  const path = options.path ?? "/ag-ui";
  return {
    name: "ag-ui",
    async handle({ request, path: requested, host }) {
      if (requested !== path) return undefined;
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      const input = parseRunInput(await host.json());
      const { signal, gone } = runSignal(request);
      return sse(respond(), { onGone: gone });

      async function* respond(): AsyncGenerator<AgUiEvent> {
        try {
          const asks = (await host.owns(input.threadId)) ? host.runtime.getOpenAsks(input.threadId) : [];
          const run = await host.run(input.threadId, { ...toRunInput(input, asks), signal });
          const answered = asks.flatMap((ask) => (ask.kind === "tool" ? [askCallId(ask)] : []));
          yield* encodeRun(run, createAgUiEncoder({ ...input, turnId: run.turnId, clientCalls: answered }));
        } catch (failure) {
          // A stream may open with RUN_ERROR: the thread is waiting on something else, or on nothing.
          if (!(failure instanceof CavemanError)) throw failure;
          yield { type: "RUN_ERROR", message: failure.message, code: failure.code };
        }
      }
    },
  };
}

interface RunAgentInput {
  readonly threadId: string;
  readonly runId: string;
  readonly messages: ReadonlyArray<Record<string, any>>;
  readonly tools: ReadonlyArray<ClientTool>;
  readonly context: ReadonlyArray<{ readonly description: string; readonly value: string }>;
  readonly state: unknown;
  readonly resume: ReadonlyArray<Record<string, any>>;
}

const listOf = (body: Record<string, any>, field: string): ReadonlyArray<Record<string, any>> => {
  const value = body[field] ?? [];
  if (!Array.isArray(value) || !value.every(isRecord)) throw invalid(`${field} must be a list of objects.`);
  return value;
};

function parseRunInput(body: Record<string, any>): RunAgentInput {
  for (const field of ["threadId", "runId"]) {
    if (typeof body[field] !== "string" || body[field] === "") throw invalid(`${field} is required.`);
  }
  if (!Array.isArray(body.messages)) throw invalid("messages is required.");
  return {
    threadId: body.threadId,
    runId: body.runId,
    messages: listOf(body, "messages"),
    tools: listOf(body, "tools").map((tool) => ({ name: tool.name, description: tool.description ?? "", input_schema: objectSchema(tool.parameters) })),
    context: listOf(body, "context").map((entry) => ({ description: String(entry.description ?? ""), value: String(entry.value ?? "") })),
    state: body.state,
    resume: listOf(body, "resume"),
  };
}

function resumeReply(ask: Ask, entry: Record<string, any>): AskReply {
  if (entry.status === "cancelled") return declined(ask, "The user dismissed this without answering.");
  if (entry.status !== "resolved") throw invalid(`resume status ${JSON.stringify(entry.status)} is neither resolved nor cancelled.`);
  const { payload } = entry;
  if (ask.kind === "approval") {
    const approved = isRecord(payload) ? payload.approved : payload;
    if (typeof approved !== "boolean") throw invalid(`The answer to ${ask.ask_id} needs {"approved": true} or {"approved": false}.`);
    return approvalReply(ask, approved, isRecord(payload) ? (payload.reason ?? payload.message) : undefined);
  }
  return ask.kind === "question" ? questionReply(ask, payload) : toolReply(ask, payload);
}

function toRunInput(input: RunAgentInput, asks: ReadonlyArray<Ask>): ThreadRunInput {
  const last = input.messages.at(-1);
  const text = last?.role === "user" ? textOf(last.content) : "";
  const resume = new Map(input.resume.map((entry) => [entry.interruptId, entry]));
  const results = new Map(input.messages.filter((m) => m.role === "tool").map((m) => [m.toolCallId, m]));
  const replies = asks.flatMap((ask): Array<AskReply> => {
    const entry = resume.get(ask.ask_id);
    if (entry !== undefined) return [resumeReply(ask, entry)];
    const result = ask.kind === "tool" ? results.get(askCallId(ask)) : undefined;
    if (result === undefined) return [];
    return [typeof result.error === "string" ? toolReply(ask, result.error, true) : toolReply(ask, textOf(result.content))];
  });
  const open = new Set(asks.map((ask) => ask.ask_id));
  const late = [...resume.keys()].filter((id) => !open.has(id)).map((id) => lateReply(String(id)));

  const grounding = [
    ...input.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)),
    ...input.context.map(({ description, value }) => `${description}:\n${value}`),
    ...(input.state === undefined || input.state === null || (isRecord(input.state) && Object.keys(input.state).length === 0)
      ? []
      : [`Application state:\n${JSON.stringify(input.state)}`]),
  ].filter((entry) => entry.trim() !== "");

  return {
    ...(text === "" ? {} : { text, history: conversation(input.messages.slice(0, -1)) }),
    replies: [...replies, ...late],
    clientTools: input.tools,
    ...(grounding.length === 0 ? {} : { developerContext: grounding.join("\n\n") }),
  };
}

/** What was said, without the calls: the thread keeps its own record of those. */
const conversation = (messages: ReadonlyArray<Record<string, any>>): ReadonlyArray<HistoryMessage> =>
  messages.flatMap(({ role, content }) => (role === "user" || role === "assistant") && textOf(content) !== "" ? [{ role, text: textOf(content) }] : []);

export interface AgUiEncoderOptions {
  readonly threadId: string;
  readonly runId: string;
  readonly turnId: string;
  /** Tools the application runs; their results are its own to say. */
  readonly tools: ReadonlyArray<ClientTool>;
  /** Calls of theirs an earlier run made and this one was given the results of. */
  readonly clientCalls?: ReadonlyArray<string>;
}

/** AG-UI counts every prompt token as input, and what was read from or written to a cache as part of it. */
function tokenUsage(usage: Usage, model: string | undefined): Record<string, unknown> {
  const cacheWrite = usage.cache_write_tokens ?? 0;
  const inputTokens = usage.input_tokens + usage.cache_read_tokens + cacheWrite;
  return {
    ...(model === undefined ? {} : { model }),
    inputTokens,
    outputTokens: usage.output_tokens,
    totalTokens: inputTokens + usage.output_tokens,
    cachedInputTokens: usage.cache_read_tokens,
    ...(usage.cache_write_tokens === undefined ? {} : { cacheWriteInputTokens: cacheWrite }),
  };
}

export function createAgUiEncoder(options: AgUiEncoderOptions): RunEncoder<AgUiEvent> {
  const { threadId, runId, turnId } = options;
  const parts = createPartAssembler(turnId);
  const clientTools = new Set(options.tools.map((tool) => tool.name));
  const clientCalls = new Set(options.clientCalls ?? []);
  const unanswered = new Set<string>();
  const subagents = new Set<string>();
  let parent: string | undefined;
  let model: string | undefined;

  const call = (id: string, name: string, input: unknown): Array<AgUiEvent> => [
    { type: "TOOL_CALL_START", toolCallId: id, toolCallName: name },
    { type: "TOOL_CALL_ARGS", toolCallId: id, delta: JSON.stringify(input ?? {}) },
    { type: "TOOL_CALL_END", toolCallId: id },
  ];

  const onEvent = (event: SessionEvent): Array<AgUiEvent> => {
    switch (event.type) {
      case "session.status":
        model = event.data.model ?? model;
        return [];
      case "plan.updated":
        return [{ type: "ACTIVITY_SNAPSHOT", messageId: `${turnId}:plan`, activityType: "PLAN", content: { explanation: event.data.explanation ?? "", steps: event.data.steps } }];
      case "plan.proposed":
        return [{ type: "ACTIVITY_SNAPSHOT", messageId: event.data.plan_id, activityType: "caveman.plan_proposal", content: { ...event.data } }];
      case "agent.ui.block":
        return [{ type: "ACTIVITY_SNAPSHOT", messageId: `${turnId}:${event.data.id}`, activityType: `caveman.ui.${event.data.component}`, content: { ...event.data } }];
      case "agent.subagent": {
        const { title, status, summary } = event.data;
        const id = event.data.thread_id ?? title;
        const started = subagents.has(id) ? [] : [{ type: "SUBAGENT_STARTED", subagentRunId: id, name: title }];
        subagents.add(id);
        if (status === "running") return started;
        subagents.delete(id);
        return [
          ...started,
          status === "failed"
            ? { type: "SUBAGENT_ERROR", subagentRunId: id, message: summary ?? "The subagent failed." }
            : { type: "SUBAGENT_FINISHED", subagentRunId: id, ...(summary === undefined ? {} : { result: summary }) },
        ];
      }
      case "requires_action": {
        // A host that shows no call for a caller's tool still asks for one: the ask stands for it.
        if (event.data.kind !== "tool" || unanswered.has(askCallId(event.data))) return [];
        unanswered.add(askCallId(event.data));
        return call(askCallId(event.data), event.data.name, event.data.input);
      }
      case "checkpoint.created":
        return [{ type: "CUSTOM", name: "caveman.checkpoint", value: event.data }];
      default:
        return [];
    }
  };

  const encode = (part: RunPart): ReadonlyArray<AgUiEvent> => {
    switch (part.type) {
      case "step":
        parent = undefined;
        return [];
      case "text-start":
        parent = part.id;
        return [{ type: "TEXT_MESSAGE_START", messageId: part.id, role: "assistant" }];
      case "text-delta":
        return [{ type: "TEXT_MESSAGE_CONTENT", messageId: part.id, delta: part.delta }];
      case "text-end":
        return [{ type: "TEXT_MESSAGE_END", messageId: part.id }];
      case "reasoning-start":
        return [{ type: "REASONING_START", messageId: part.id }, { type: "REASONING_MESSAGE_START", messageId: part.id, role: "reasoning" }];
      case "reasoning-delta":
        return [{ type: "REASONING_MESSAGE_CONTENT", messageId: part.id, delta: part.delta }];
      case "reasoning-end":
        return [{ type: "REASONING_MESSAGE_END", messageId: part.id }, { type: "REASONING_END", messageId: part.id }];
      case "tool-start":
        unanswered.add(part.id);
        if (clientTools.has(part.name)) clientCalls.add(part.id);
        return [{ type: "TOOL_CALL_START", toolCallId: part.id, toolCallName: part.name, ...(parent === undefined ? {} : { parentMessageId: parent }) }];
      case "tool-args":
        return [{ type: "TOOL_CALL_ARGS", toolCallId: part.id, delta: part.delta }];
      case "tool-call":
        return [{ type: "TOOL_CALL_END", toolCallId: part.id }];
      case "tool-output":
        return [{ type: "CUSTOM", name: "caveman.tool_output", value: { toolCallId: part.id, delta: part.delta } }];
      case "tool-result":
        unanswered.delete(part.id);
        if (clientCalls.has(part.id)) return [];
        return [
          {
            type: "TOOL_CALL_RESULT",
            messageId: `${part.id}:result`,
            toolCallId: part.id,
            role: "tool",
            content: part.content.every((item) => item.type === "text")
              ? part.text
              : part.content.map((item) => (item.type === "text" ? item : { type: "image", source: { type: "data", value: item.data, mimeType: item.mimeType } })),
            ...(part.isError ? { metadata: { isError: true } } : {}),
          },
        ];
      case "event":
        return onEvent(part.event);
    }
  };

  const closeSubagents = (interruptIds?: ReadonlyArray<string>): Array<AgUiEvent> =>
    [...subagents].map((id) =>
      interruptIds === undefined
        ? { type: "SUBAGENT_ERROR", subagentRunId: id, message: "The run stopped before the subagent finished." }
        : { type: "SUBAGENT_FINISHED", subagentRunId: id, outcome: { type: "suspended", ...(interruptIds.length === 0 ? {} : { interruptIds }) } },
    );

  const finished = (outcome: ThreadRunOutcome): Array<AgUiEvent> => {
    const usage = outcome.usage === undefined ? {} : { usage: [tokenUsage(outcome.usage, model)] };
    const finish = { type: "RUN_FINISHED", threadId, runId };
    switch (outcome.status) {
      case "failed": {
        const { code, message } = failureOf(outcome);
        return [{ type: "RUN_ERROR", message, code, ...usage }];
      }
      case "requires_action": {
        const interrupts = outcome.asks.flatMap((ask) => (ask.kind === "tool" ? [] : [interruptOf(ask)]));
        return [
          ...closeSubagents(interrupts.map((interrupt) => interrupt.id as string)),
          { ...finish, outcome: interrupts.length > 0 ? { type: "interrupt", interrupts } : { type: "success", pendingToolCallIds: [...unanswered] } },
        ];
      }
      case "completed":
        return [...closeSubagents(), { ...finish, ...(outcome.text === "" ? {} : { result: outcome.text }), outcome: { type: "success" }, ...usage }];
      default:
        return [...closeSubagents(), { ...finish, outcome: { type: "cancelled" }, ...usage }];
    }
  };

  return {
    start: () => [{ type: "RUN_STARTED", threadId, runId, protocolVersion: AG_UI_VERSION }],
    event: (event: LiveSessionEvent) => parts.push(event).flatMap(encode),
    end: (outcome) => [...parts.close().flatMap(encode), ...finished(outcome)],
  };
}

function interruptOf(ask: Exclude<Ask, { kind: "tool" }>): Record<string, unknown> {
  const bound = ask.tool_use_id === undefined ? {} : { toolCallId: ask.tool_use_id };
  if (ask.kind === "question") {
    return {
      id: ask.ask_id,
      reason: "input_required",
      message: askMessage(ask),
      ...bound,
      responseSchema: questionSchema(ask),
      metadata: { "ag-ui:tool-execution": "server", ...(ask.questions === undefined ? {} : { questions: ask.questions }) },
    };
  }
  return {
    id: ask.ask_id,
    reason: ask.tool_use_id === undefined ? "confirmation" : "tool_call",
    message: askMessage(ask),
    ...bound,
    responseSchema: { type: "object", properties: { approved: { type: "boolean" }, reason: { type: "string" } }, required: ["approved"] },
    ...(ask.expires_at === undefined ? {} : { expiresAt: ask.expires_at }),
    metadata: { "ag-ui:tool-execution": "server", ...(ask.name === undefined ? {} : { toolName: ask.name }), ...(ask.input === undefined ? {} : { input: ask.input }) },
  };
}
