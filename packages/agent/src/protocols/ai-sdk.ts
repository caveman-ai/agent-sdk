// The AI SDK's UI message stream (https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol): what `useChat` posts and reads.
// AI Elements, assistant-ui and any other `useChat` interface drive a Caveman agent through this.

import { randomUUID } from "node:crypto";

import { objectSchema } from "../client-tools.ts";
import type { ThreadRunInput } from "../thread-runtime.ts";
import { CavemanError, type Ask, type AskReply, type ClientTool, type HistoryMessage, type SessionEvent } from "../types.ts";
import { createPartAssembler, type RunPart, type ToolContent } from "./parts.ts";
import { encodeRun, failureOf, invalid, isRecord, runSignal, sse, textOf, type AgentProtocol, type RunEncoder } from "./protocol.ts";
import { approvalReply, askCallId, askMessage, declined, lateReply, questionReply, toolReply } from "./replies.ts";

export interface UiMessageChunk {
  readonly type: string;
  readonly [field: string]: unknown;
}

export interface AiSdkOptions {
  /** Where the endpoint lives under the server's base path. Default `/ai-sdk`. */
  readonly path?: string;
  /**
   * Tools the browser runs: `useChat` answers their calls with `addToolOutput`. The AI SDK declares these on the
   * server. A request that carries its own (`tools`, as assistant-ui sends them) adds to these.
   */
  readonly clientTools?: ReadonlyArray<ClientTool>;
}

/** Serves the agent to `useChat`. A chat's `id` is its thread. */
export function aiSdk(options: AiSdkOptions = {}): AgentProtocol {
  const path = options.path ?? "/ai-sdk";
  return {
    name: "ai-sdk",
    async handle({ request, path: requested, host }) {
      if (requested !== path) return undefined;
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      const body = await host.json();
      if (typeof body.id !== "string" || body.id === "") throw invalid("id is required.");
      if (!Array.isArray(body.messages) || !body.messages.every(isRecord)) throw invalid("messages is required.");
      const known = await host.owns(body.id);
      const asks = known ? host.runtime.getOpenAsks(body.id) : [];
      const { input, answers } = toRunInput(body, asks, known);
      const clientTools = [...(options.clientTools ?? []), ...requestTools(body.tools)];
      const { signal, gone } = runSignal(request);
      const run = await host.run(body.id, { ...input, clientTools, signal });
      const last: Record<string, any> | undefined = body.messages.at(-1);
      const continues = last?.role === "assistant" && typeof last.id === "string";
      const encoder = createAiSdkEncoder({
        turnId: run.turnId,
        // An answered message goes on where it stopped; anything else is a new one, even from the same turn.
        messageId: continues ? last!.id : `msg_${randomUUID()}`,
        continues,
        answers,
      });
      return sse(encodeRun(run, encoder), { headers: { "x-vercel-ai-ui-message-stream": "v1" }, last: "[DONE]", onGone: gone });
    },
  };
}

const requestTools = (tools: unknown): ReadonlyArray<ClientTool> =>
  isRecord(tools)
    ? Object.entries(tools).filter(([, tool]) => isRecord(tool)).map(([name, tool]) => ({ name, description: String(tool.description ?? ""), input_schema: objectSchema(tool.parameters) }))
    : [];

const conversation = (messages: ReadonlyArray<Record<string, any>>): ReadonlyArray<HistoryMessage> =>
  messages.flatMap(({ role, parts }) => ((role === "user" || role === "assistant") && textOf(parts) !== "" ? [{ role, text: textOf(parts) }] : []));

interface Answer {
  readonly ask: Ask;
  readonly reply: AskReply;
}

function toRunInput(body: Record<string, any>, asks: ReadonlyArray<Ask>, known: boolean): { readonly input: ThreadRunInput; readonly answers: ReadonlyArray<Answer> } {
  const messages: ReadonlyArray<Record<string, any>> = body.messages;
  const last = messages.at(-1);
  const text = last?.role === "user" ? textOf(last.parts) : "";
  if (last?.role === "user" && text === "") throw invalid("The message has no text.");
  const parts: ReadonlyArray<Record<string, any>> = messages.findLast((message) => message.role === "assistant")?.parts ?? [];

  const answers = asks.flatMap((ask): Array<Answer> => {
    const reply = replyIn(parts, ask) ?? (text === "" ? undefined : declined(ask, "The user sent a new message instead of answering."));
    return reply === undefined ? [] : [{ ask, reply }];
  });
  const open = new Set(asks.map((ask) => ask.ask_id));
  const late = parts.flatMap((part) => (part.state === "approval-responded" && !open.has(part.approval?.id) ? [lateReply(String(part.approval?.id))] : []));
  const replies = [...answers.map(({ reply }) => reply), ...(text === "" ? late : [])];
  if (text === "" && replies.length === 0) {
    throw asks.length > 0
      ? new CavemanError("asks_open", `The chat waits on an answer to ${asks.map(askCallId).join(", ")}.`)
      : new CavemanError("ask_not_open", "The chat waits on nothing this message answers.");
  }
  // `useChat` may post the whole chat or only its last message, so the thread's own history stands unless the person
  // regenerated or edited a message, or the thread is new here.
  const rewritten = body.trigger === "regenerate-message" || typeof body.messageId === "string";
  return {
    answers,
    input: {
      replies,
      ...(text === "" ? {} : { text }),
      ...(text !== "" && asks.length === 0 && (rewritten || !known) ? { history: conversation(messages.slice(0, -1)) } : {}),
    },
  };
}

function replyIn(parts: ReadonlyArray<Record<string, any>>, ask: Ask): AskReply | undefined {
  if (ask.kind === "approval") {
    const part = parts.find((item) => item.approval?.id === ask.ask_id && item.state === "approval-responded");
    return part === undefined ? undefined : approvalReply(ask, part.approval.approved === true, part.approval.reason);
  }
  const part = parts.find((item) => item.toolCallId === askCallId(ask));
  if (part?.state === "output-error") return ask.kind === "tool" ? toolReply(ask, part.errorText, true) : declined(ask, String(part.errorText));
  if (part?.state !== "output-available") return undefined;
  return ask.kind === "tool" ? toolReply(ask, part.output) : questionReply(ask, part.output);
}

export interface AiSdkEncoderOptions {
  readonly turnId: string;
  readonly messageId: string;
  /** The message is one the browser has, with the calls earlier runs showed in it. */
  readonly continues?: boolean;
  /** What this run was given the answers to. */
  readonly answers?: ReadonlyArray<Answer>;
}

/** A tool's own value: tools say objects as JSON text, and an interface renders the object. */
function outputValue(text: string, content: ReadonlyArray<ToolContent>): unknown {
  if (content.some((part) => part.type === "image")) return { text, content };
  if (!/^\s*[[{]/.test(text)) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function createAiSdkEncoder(options: AiSdkEncoderOptions): RunEncoder<UiMessageChunk> {
  const parts = createPartAssembler(options.turnId);
  const answers = options.answers ?? [];
  // The browser already holds the output of what it answered.
  const answered = new Set(answers.filter(({ ask }) => ask.kind !== "approval").map(({ ask }) => askCallId(ask)));
  const denied = new Set(answers.filter(({ reply }) => reply.type === "user.approval" && reply.decision === "deny").map(({ ask }) => askCallId(ask)));
  const shown = new Set<string>();
  let inStep = false;
  let afterResult = false;
  let model: string | undefined;

  const endStep = (): Array<UiMessageChunk> => {
    if (!inStep) return [];
    inStep = false;
    return [{ type: "finish-step" }];
  };

  const beginStep = (): Array<UiMessageChunk> => {
    const chunks = [...endStep(), { type: "start-step" }];
    inStep = true;
    afterResult = false;
    return chunks;
  };

  /** An ask no visible call stands for is shown as a call of its own. */
  const showAsk = (ask: Ask, toolName: string, input: unknown): Array<UiMessageChunk> => {
    if (shown.has(askCallId(ask))) return [];
    shown.add(askCallId(ask));
    return [...(inStep ? [] : beginStep()), { type: "tool-input-available", toolCallId: askCallId(ask), toolName, input: input ?? {} }];
  };

  const onEvent = (event: SessionEvent): Array<UiMessageChunk> => {
    switch (event.type) {
      case "session.status":
        model = event.data.model ?? model;
        return [];
      case "requires_action": {
        const ask = event.data;
        if (ask.kind === "tool") return showAsk(ask, ask.name, ask.input);
        if (ask.kind === "question") return showAsk(ask, "ask_user_question", { question: ask.question, options: ask.options, questions: ask.questions });
        return [
          ...showAsk(ask, ask.name ?? "approval", ask.input),
          { type: "tool-approval-request", approvalId: ask.ask_id, toolCallId: askCallId(ask), reason: askMessage(ask) },
        ];
      }
      case "plan.updated":
        return [{ type: "data-plan", id: `${options.turnId}:plan`, data: { explanation: event.data.explanation, steps: event.data.steps } }];
      case "plan.proposed":
        return [{ type: "data-plan-proposal", id: event.data.plan_id, data: event.data }];
      case "agent.ui.block":
        return [{ type: "data-ui-block", id: `${options.turnId}:${event.data.id}`, data: event.data }];
      case "agent.subagent":
        return [{ type: "data-subagent", id: event.data.thread_id ?? event.data.title, data: event.data }];
      default:
        return [];
    }
  };

  const encode = (part: RunPart): ReadonlyArray<UiMessageChunk> => {
    switch (part.type) {
      case "step":
        return beginStep();
      case "text-start":
      case "reasoning-start":
        return [{ type: part.type, id: part.id }];
      case "text-delta":
      case "reasoning-delta":
        return [{ type: part.type, id: part.id, delta: part.delta }];
      case "text-end":
      case "reasoning-end":
        return [{ type: part.type, id: part.id }];
      case "tool-start":
        shown.add(part.id);
        return [{ type: "tool-input-start", toolCallId: part.id, toolName: part.name }];
      case "tool-args":
        return [{ type: "tool-input-delta", toolCallId: part.id, inputTextDelta: part.delta }];
      case "tool-call":
        return [{ type: "tool-input-available", toolCallId: part.id, toolName: part.name, input: part.input }];
      case "tool-output":
        return [{ type: "data-tool-output", data: { toolCallId: part.id, delta: part.delta }, transient: true }];
      case "tool-result":
        afterResult = true;
        // A result is told to the message that shows its call; the browser refuses one it cannot place.
        if (answered.has(part.id) || !(options.continues === true || shown.has(part.id))) return [];
        if (denied.has(part.id)) return [{ type: "tool-output-denied", toolCallId: part.id }];
        return [
          part.isError
            ? { type: "tool-output-error", toolCallId: part.id, errorText: part.text }
            : { type: "tool-output-available", toolCallId: part.id, output: outputValue(part.text, part.content) },
        ];
      case "event":
        return onEvent(part.event);
    }
  };

  return {
    start: () => [
      { type: "start", messageId: options.messageId },
      // An approval shown as its own call gets no result from the turn: its decision is its output.
      ...answers.flatMap(({ ask, reply }): Array<UiMessageChunk> =>
        options.continues !== true || reply.type !== "user.approval" || ask.tool_use_id !== undefined
          ? []
          : [reply.decision === "deny" ? { type: "tool-output-denied", toolCallId: ask.ask_id } : { type: "tool-output-available", toolCallId: ask.ask_id, output: { approved: true } }],
      ),
    ],
    event: (event) => parts.push(event).flatMap(encode),
    end: (outcome) => {
      const chunks = parts.close().flatMap(encode);
      // A last step of finished calls reads as one still to be sent on; a turn that ended is not.
      if (afterResult && outcome.status !== "requires_action") chunks.push(...beginStep());
      chunks.push(...endStep());
      if (outcome.status === "interrupted") return [...chunks, { type: "abort", reason: "interrupted" }];
      if (outcome.status === "failed") chunks.push({ type: "error", errorText: failureOf(outcome).message });
      return [
        ...chunks,
        {
          type: "finish",
          finishReason: outcome.status === "completed" ? "stop" : outcome.status === "requires_action" ? "tool-calls" : outcome.status === "failed" ? "error" : "length",
          ...(outcome.usage === undefined ? {} : { messageMetadata: { usage: outcome.usage, ...(model === undefined ? {} : { model }) } }),
        },
      ];
    },
  };
}
