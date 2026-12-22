// Any AG-UI agent as a thread backend: LangGraph, CrewAI, Mastra, Google ADK, Pydantic AI, Strands, Microsoft Agent
// Framework, LlamaIndex, Agno and the rest speak it. Its threads are Caveman threads: journaled, served over every
// protocol the agent server speaks, and shown by the same React hooks.

import { toolOutput } from "./protocols/parts.ts";
import { AG_UI_VERSION } from "./protocols/ag-ui.ts";
import { createAgUiReader } from "./protocols/ag-ui-reader.ts";
import { isRecord } from "./protocols/protocol.ts";
import { applyJsonPatch } from "./json-patch.ts";
import { addUsage } from "./harness-events.ts";
import type { BackendTurnContext, BackendTurnOutcome, ThreadBackend } from "./thread-runtime.ts";
import { CavemanError, ZERO_USAGE, type HistoryMessage, type StructuredQuestion, type Usage } from "./types.ts";

export interface AgUiBackendOptions {
  /** The agent's AG-UI endpoint. */
  readonly url: string;
  /** Sent with every run: the agent's credentials. */
  readonly headers?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>);
  /** Shown as the thread's backend. Default `ag-ui`. */
  readonly name?: string;
  /** The state a new thread starts from. */
  readonly initialState?: unknown;
  /** Passed through to the agent on every run, as its integration defines. */
  readonly forwardedProps?: unknown;
  readonly fetch?: typeof globalThis.fetch;
}

type Json = Record<string, any>;

/** What AG-UI keeps on the client between runs: the whole conversation, and the agent's state. */
interface Conversation {
  messages: Array<Json>;
  state: unknown;
  usage: Usage;
}

interface RunEnd {
  readonly outcome: Json | undefined;
  /** What it asked for by a custom event, as agents did before interrupts were an outcome and LangGraph's still do. */
  readonly customInterrupts: ReadonlyArray<Json>;
  readonly usage: Usage | undefined;
}

const PATCH_OPERATIONS = new Set(["add", "remove", "replace", "move", "copy", "test"]);

const LINE_LIMIT = 16 * 1024 * 1024;

const told = (history: ReadonlyArray<HistoryMessage>): Array<Json> => history.map(({ role, text }, i) => ({ id: `history_${i}`, role, content: text }));

export function createAgUiBackend(options: AgUiBackendOptions): ThreadBackend {
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const conversations = new Map<string, Conversation>();

  const post = async (body: Json, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> => {
    const headers = typeof options.headers === "function" ? await options.headers() : options.headers;
    // A redirect would carry the credentials somewhere they were not given for.
    const response = await fetchFn(options.url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: { ...headers, "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(body),
    });
    if (!response.ok || response.body === null) {
      const said = (await response.text().catch(() => "")).slice(0, 300);
      throw new CavemanError("agent_unavailable", `The AG-UI agent answered ${response.status}${said === "" ? "" : `: ${said}`}`);
    }
    return response.body;
  };

  return {
    name: options.name ?? "ag-ui",
    capabilities: {
      streaming_deltas: true,
      streaming_tool_output: false,
      plan_mode: false,
      structured_plans: false,
      structured_questions: true,
      subagents: true,
      steering: false,
      checkpoints: false,
      cloud_hosted: false,
      client_tools: true,
    },

    async runTurn(ctx: BackendTurnContext): Promise<BackendTurnOutcome> {
      const known = conversations.get(ctx.thread.id);
      const conversation = known ?? { messages: told(ctx.priorMessages), state: options.initialState ?? {}, usage: ZERO_USAGE };
      conversations.set(ctx.thread.id, conversation);
      // Only what was said is edited: the state is shared with the agent, and what it cost was spent.
      if (ctx.historyReplaced) conversation.messages = told(ctx.priorMessages);
      conversation.messages.push({ id: ctx.inputId, role: "user", content: ctx.text });

      const callers = new Set(ctx.clientTools.map((tool) => tool.name));
      let usage = ZERO_USAGE;
      let resume: Array<Json> | undefined;
      let forwardedProps = options.forwardedProps ?? {};
      let text = "";
      try {
        for (let n = 1; ; n++) {
          const input = {
            threadId: ctx.thread.id,
            runId: `${ctx.turnId}_${n}`,
            protocolVersion: AG_UI_VERSION,
            messages: conversation.messages,
            // Agents from before 1.0 refuse a run that leaves any of these out.
            tools: ctx.clientTools.map(({ name, description, input_schema }) => ({ name, description, parameters: input_schema })),
            context: [ctx.systemContext, ctx.developerContext].flatMap((value) => (value === undefined ? [] : [{ description: "Context for this message", value }])),
            state: conversation.state ?? {},
            forwardedProps,
            ...(resume === undefined ? {} : { resume }),
          };
          const teller = createRunTeller(ctx, conversation);
          const reader = createAgUiReader();
          for await (const frame of readFrames(await post(input, ctx.signal))) for (const event of reader.take(frame)) await teller.tell(event);
          for (const event of reader.end()) await teller.tell(event);
          const end = teller.end();
          [resume, forwardedProps] = [undefined, options.forwardedProps ?? {}];
          text = teller.text() || text;
          if (end.usage !== undefined) {
            usage = addUsage(usage, end.usage);
            conversation.usage = addUsage(conversation.usage, end.usage);
            await ctx.emitDurable("session.usage", conversation.usage);
          }

          if (end.outcome?.type === "cancelled") {
            closeCalls(conversation);
            return { stopReason: "interrupted", text, usage };
          }
          if (end.outcome?.type === "interrupt") {
            const interrupts: ReadonlyArray<Json> = Array.isArray(end.outcome.interrupts) ? end.outcome.interrupts.filter(isRecord) : [];
            if (interrupts.length === 0) throw new CavemanError("protocol_error", "The AG-UI agent interrupted without saying what for.");
            // Together: one run of ours ends when all of them are asked.
            resume = await Promise.all(interrupts.map((interrupt) => answerInterrupt(ctx, conversation, interrupt)));
            continue;
          }
          if (end.customInterrupts.length > 0) {
            const answers = await Promise.all(end.customInterrupts.map((interrupt) => answerCustomInterrupt(ctx, conversation, interrupt)));
            // Agents that ask this way take one answer this way, and some take no other; several need naming.
            if (answers.length > 1) resume = answers;
            else forwardedProps = { ...(isRecord(options.forwardedProps) ? options.forwardedProps : {}), command: { resume: answers[0]!.payload } };
            continue;
          }
          // Calls to its own tools the agent left open are its own to finish.
          const pending = teller.unanswered().filter((call) => callers.has(call.name));
          if (pending.length === 0) return { stopReason: "end_turn", text, usage };
          const results = await Promise.all(pending.map(({ id, name, input: args }) => ctx.requestTool({ name, input: args, tool_use_id: id })));
          for (const [i, { content, isError }] of results.entries()) {
            const { id } = pending[i]!;
            conversation.messages.push({ id: `${id}:result`, role: "tool", toolCallId: id, content, ...(isError ? { error: content } : {}) });
            await ctx.emitDurable("agent.tool_result", { tool_use_id: id, is_error: isError, output: content, turn_id: ctx.turnId });
          }
        }
      } catch (failure) {
        closeCalls(conversation);
        throw failure;
      }
    },

    async closeThread(threadId: string) {
      conversations.delete(threadId);
    },
  };
}

/** Gives the calls a stopped turn left open a result: models refuse to read on from a call with none. */
function closeCalls(conversation: Conversation): void {
  const answered = new Set(conversation.messages.map((message) => message.toolCallId));
  conversation.messages = conversation.messages.flatMap((message) => [
    message,
    ...(message.toolCalls ?? [])
      .filter((call: Json) => !answered.has(call.id))
      .map((call: Json) => ({ id: `${call.id}:result`, role: "tool", toolCallId: call.id, content: "The turn stopped before this call finished.", error: "Stopped." })),
  ]);
}

/** The JSON of each server-sent event. */
async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<Json> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  const flush = (): Json | undefined => {
    if (data.length === 0) return undefined;
    const text = data.join("\n");
    data = [];
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      throw new CavemanError("protocol_error", "The AG-UI agent sent a frame that is not JSON.");
    }
    if (!isRecord(event) || typeof event.type !== "string") throw new CavemanError("protocol_error", "The AG-UI agent sent an event with no type.");
    return event;
  };
  // Leaving the loop, by an error or an early return, cancels the body and with it the agent's run.
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > LINE_LIMIT) throw new CavemanError("protocol_error", "The AG-UI agent sent an event that is too large.");
    // A CR at the very end may be half of a CRLF.
    const lines = buffer.split(/\r\n|\n|\r(?!$)/);
    buffer = lines.pop()!;
    for (const line of lines) {
      if (line === "") {
        const event = flush();
        if (event !== undefined) yield event;
      } else if (line.startsWith("data:")) data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
    }
  }
  const last = flush();
  if (last !== undefined) yield last;
}

interface OpenCall {
  readonly id: string;
  readonly name: string;
  args: string;
  /** Its arguments are whole and the thread has been told of it. */
  said: boolean;
  answered: boolean;
}

const parsed = (json: string): unknown => {
  try {
    return json === "" ? {} : JSON.parse(json);
  } catch {
    return json;
  }
};

/** Tells the thread of one AG-UI run, and keeps the conversation the next run has to carry. */
function createRunTeller(ctx: BackendTurnContext, conversation: Conversation) {
  const turn = { turn_id: ctx.turnId };
  const texts = new Map<string, Json>();
  const thoughts = new Map<string, { text: string; readonly owner: string | undefined }>();
  const calls = new Map<string, OpenCall>();
  const subagents = new Map<string, string>();
  const said = new Set(conversation.messages.map((message) => message.id));
  /** Calls an earlier run told of: one that runs a call after its approval may propose it again. */
  const toldCalls = new Set(conversation.messages.flatMap((message) => (message.toolCalls ?? []).map((call: Json) => call.id)));
  let failure: CavemanError | undefined;
  let lastText = "";
  let finished: Pick<RunEnd, "outcome" | "usage"> | undefined;
  const customInterrupts: Array<Json> = [];

  const ownerOf = (event: Json) => (typeof event.subagentRunId === "string" ? { subagentRunId: event.subagentRunId } : {});

  /** Tells the thread of a message. A subagent's goes to its parent, which says what came of it. */
  const say = async (message: Json): Promise<void> => {
    said.add(message.id);
    if (message.role !== "assistant" || typeof message.content !== "string" || message.content === "" || message.subagentRunId !== undefined) return;
    lastText = message.content;
    await ctx.emitDurable("agent.message", { item_id: message.id, text: message.content, ...turn });
  };

  const sayCall = async (call: OpenCall): Promise<void> => {
    if (call.said) return;
    call.said = true;
    await ctx.emitDurable("agent.tool_use", { id: call.id, name: call.name, input: parsed(call.args), ...turn });
  };

  const holder = (event: Json): Json => {
    const id = event.parentMessageId ?? event.toolCallId;
    const found = conversation.messages.find((message) => message.id === id && message.role === "assistant");
    if (found !== undefined) return found;
    const message = { id, role: "assistant", ...ownerOf(event) };
    conversation.messages.push(message);
    said.add(id);
    return message;
  };

  const restated = async (messages: ReadonlyArray<Json>): Promise<void> => {
    // What is on the page only, never goes back.
    conversation.messages = messages.filter((message) => message.role !== "activity");
    const asked = conversation.messages.findLastIndex((message) => message.role === "user");
    for (const [i, message] of conversation.messages.entries()) {
      if (i > asked && !said.has(message.id) && message.content !== lastText) await say(message);
      said.add(message.id);
    }
  };

  const tell = async (event: Json): Promise<void> => {
    switch (event.type) {
      case "TEXT_MESSAGE_START": {
        // A message closed and opened again goes on where it stopped.
        const message = conversation.messages.find((item) => item.id === event.messageId) ?? { id: event.messageId, role: event.role ?? "assistant", ...ownerOf(event) };
        if (!conversation.messages.includes(message)) conversation.messages.push(message);
        message.content ??= "";
        texts.set(event.messageId, message);
        return;
      }
      case "TEXT_MESSAGE_CONTENT": {
        const message = texts.get(event.messageId)!;
        message.content += event.delta;
        if (message.role === "assistant" && message.subagentRunId === undefined) ctx.emitDelta("agent.message.delta", { item_id: event.messageId, delta: event.delta, ...turn });
        return;
      }
      case "TEXT_MESSAGE_END": {
        const message = texts.get(event.messageId)!;
        texts.delete(event.messageId);
        return say(message);
      }
      case "REASONING_MESSAGE_START":
        thoughts.set(event.messageId, { text: "", owner: event.subagentRunId });
        return;
      case "REASONING_MESSAGE_CONTENT": {
        const thought = thoughts.get(event.messageId)!;
        thought.text += event.delta;
        if (thought.owner === undefined) ctx.emitDelta("agent.thinking.delta", { item_id: event.messageId, delta: event.delta, ...turn });
        return;
      }
      case "REASONING_MESSAGE_END": {
        const { text, owner } = thoughts.get(event.messageId)!;
        thoughts.delete(event.messageId);
        if (text === "" || owner !== undefined) return;
        // Kept for its encrypted value, if one comes: the agent needs that back.
        conversation.messages.push({ id: event.messageId, role: "reasoning", content: text });
        return ctx.emitDurable("agent.thinking", { item_id: event.messageId, text, ...turn });
      }
      case "REASONING_ENCRYPTED_VALUE": {
        // Opaque to us; the agent needs it back with what it belongs to.
        const target = event.subtype === "tool-call"
          ? conversation.messages.flatMap((message) => message.toolCalls ?? []).find((call: Json) => call.id === event.entityId)
          : conversation.messages.find((message) => message.id === event.entityId);
        if (target !== undefined) target.encryptedValue = event.encryptedValue;
        return;
      }
      case "TOOL_CALL_START": {
        calls.set(event.toolCallId, calls.get(event.toolCallId) ?? { id: event.toolCallId, name: String(event.toolCallName), args: "", said: event.subagentRunId !== undefined || toldCalls.has(event.toolCallId), answered: false });
        const message = holder(event);
        message.toolCalls ??= [];
        if (!message.toolCalls.some((call: Json) => call.id === event.toolCallId)) message.toolCalls.push({ id: event.toolCallId, type: "function", function: { name: event.toolCallName, arguments: "" } });
        return;
      }
      case "TOOL_CALL_ARGS": {
        const call = calls.get(event.toolCallId)!;
        call.args += event.delta;
        if (!call.said) ctx.emitDelta("agent.tool_use.delta", { id: call.id, name: call.name, delta: event.delta, ...turn });
        return;
      }
      case "TOOL_CALL_END": {
        const call = calls.get(event.toolCallId)!;
        for (const message of conversation.messages) {
          const kept = message.toolCalls?.find((item: Json) => item.id === call.id);
          if (kept !== undefined) kept.function.arguments = call.args;
        }
        await sayCall(call);
        return;
      }
      case "TOOL_CALL_RESULT": {
        const call = calls.get(event.toolCallId);
        if (call !== undefined) call.answered = true;
        conversation.messages.push({ id: event.messageId, role: "tool", toolCallId: event.toolCallId, content: event.content });
        said.add(event.messageId);
        if (event.subagentRunId !== undefined) return;
        const output = Array.isArray(event.content) ? toolOutput({ content: event.content }).text : event.content;
        await ctx.emitDurable("agent.tool_result", { tool_use_id: event.toolCallId, is_error: event.metadata?.isError === true, output, ...turn });
        return;
      }
      case "STATE_SNAPSHOT":
        conversation.state = event.snapshot;
        return;
      case "STATE_DELTA":
        try {
          // An operation from a later version is left out; a patch that does not fit leaves the state as it was.
          conversation.state = applyJsonPatch(conversation.state ?? {}, event.delta.filter((operation: Json) => PATCH_OPERATIONS.has(operation?.op)));
        } catch (reason) {
          if (!(reason instanceof CavemanError)) throw reason;
        }
        return;
      case "MESSAGES_SNAPSHOT":
        return restated(event.messages);
      case "SUBAGENT_STARTED":
        subagents.set(event.subagentRunId, String(event.name));
        await ctx.emitDurable("agent.subagent", { workspace_id: null, thread_id: event.subagentRunId, title: String(event.name), status: "running" });
        return;
      case "SUBAGENT_FINISHED":
      case "SUBAGENT_ERROR": {
        // Suspended: the run that answers its interrupt goes on with it.
        if (event.outcome?.type === "suspended") return;
        const summary = event.type === "SUBAGENT_ERROR" ? event.message : event.result;
        await ctx.emitDurable("agent.subagent", {
          workspace_id: null,
          thread_id: event.subagentRunId,
          title: subagents.get(event.subagentRunId) ?? "Subagent",
          status: event.type === "SUBAGENT_ERROR" ? "failed" : "completed",
          ...(summary === undefined ? {} : { summary: (typeof summary === "string" ? summary : JSON.stringify(summary)).slice(0, 500) }),
        });
        return;
      }
      case "CUSTOM":
        if (event.name === "on_interrupt") {
          const raw: Json = isRecord(event.rawEvent) ? event.rawEvent : {};
          customInterrupts.push({
            id: typeof raw.id === "string" ? raw.id : `interrupt_${customInterrupts.length + 1}`,
            value: typeof event.value === "string" ? parsed(event.value) : event.value,
            ...(isRecord(raw.response_schema) ? { responseSchema: raw.response_schema } : {}),
          });
        }
        return;
      // A stream may replay earlier runs: the last one is this one.
      case "RUN_STARTED":
        [finished, failure] = [undefined, undefined];
        return;
      case "RUN_FINISHED":
        finished = { outcome: isRecord(event.outcome) ? event.outcome : undefined, usage: usageOf(event.usage) };
        return;
      case "RUN_ERROR":
        failure = new CavemanError(event.code || "agent_failed", event.message || "The AG-UI agent failed.");
        return;
      default:
        // New event types may appear, and activity and raw events are for the agent's own page.
    }
  };

  return {
    tell,
    end(): RunEnd {
      if (failure !== undefined) throw failure;
      return { ...finished!, customInterrupts };
    },
    text: () => lastText,
    unanswered: () => [...calls.values()].filter((call) => !call.answered).map((call) => ({ id: call.id, name: call.name, input: parsed(call.args) })),
  };
}

/** AG-UI's input count holds its cache counts; ours stands beside them. It carries no price. */
function usageOf(entries: unknown): Usage | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const sum = (field: string) => entries.reduce<number>((total, entry) => total + (typeof entry?.[field] === "number" ? entry[field] : 0), 0);
  const [read, written] = [sum("cachedInputTokens"), sum("cacheWriteInputTokens")];
  return { input_tokens: Math.max(0, sum("inputTokens") - read - written), output_tokens: sum("outputTokens"), cache_read_tokens: read, cache_write_tokens: written, cost_usd: 0 };
}

/** Puts one interrupt to the thread's caller, and answers it in the shape the agent asked for. */
async function answerInterrupt(ctx: BackendTurnContext, conversation: Conversation, interrupt: Json): Promise<Json> {
  const schema: Json = isRecord(interrupt.responseSchema) ? interrupt.responseSchema : {};
  const properties: Json = isRecord(schema.properties) ? schema.properties : {};
  const bound = typeof interrupt.toolCallId === "string" ? { tool_use_id: interrupt.toolCallId } : {};
  const answer = (payload: unknown) => ({ interruptId: interrupt.id, status: "resolved", payload });
  const message = typeof interrupt.message === "string" ? interrupt.message : undefined;

  const decides = "approved" in properties || schema.type === "boolean" || (Object.keys(schema).length === 0 && (interrupt.reason === "tool_call" || interrupt.reason === "confirmation"));
  if (decides) {
    const call = conversation.messages.flatMap((item) => item.toolCalls ?? []).find((item: Json) => item.id === interrupt.toolCallId);
    const { decision, message: why } = await ctx.requestApproval({
      ...(message === undefined ? {} : { question: message }),
      ...(call === undefined ? {} : { name: call.function.name, input: parsed(call.function.arguments) }),
      ...(typeof interrupt.expiresAt === "string" ? { expires_at: interrupt.expiresAt } : {}),
      ...bound,
    });
    const approved = decision === "allow";
    return answer(schema.type === "boolean" ? approved : { approved, ...(why === undefined || !("reason" in properties) ? {} : { reason: why }) });
  }

  const questions = Object.entries(properties).map(([id, property]): StructuredQuestion => {
    const choices = isRecord(property) ? (property.enum ?? property.items?.enum ?? property.examples ?? property.items?.examples) : undefined;
    return {
      id,
      question: String(property?.description ?? property?.title ?? id),
      ...(Array.isArray(choices) ? { options: choices.map((label) => ({ label: String(label) })) } : {}),
      ...(property?.type === "array" ? { multi_select: true } : {}),
    };
  });
  const { text, answers } = await ctx.requestQuestion({ question: message ?? String(interrupt.reason ?? "The agent needs an answer."), ...(questions.length === 0 ? {} : { questions }), ...bound });
  if (questions.length === 0) return answer(text);
  // Words alone answer the first thing asked.
  const given: Json = Object.keys(answers).length > 0 ? answers : { [questions[0]!.id]: text };
  return answer(Object.fromEntries(Object.entries(given).map(([id, value]) => [id, typed(value, properties[id])])));
}

/** Answers an interrupt that carries only the graph's own value: words, an object with a message, or calls to review. */
async function answerCustomInterrupt(ctx: BackendTurnContext, conversation: Conversation, interrupt: Json): Promise<Json> {
  const { value } = interrupt;
  if (isRecord(value) && Array.isArray(value.action_requests)) {
    // LangChain's human-in-the-loop middleware asks about each call and takes a decision on each, in order.
    const decisions = await Promise.all(
      value.action_requests.filter(isRecord).map(async (action) => {
        const question = typeof action.description === "string" ? { question: action.description } : {};
        const { decision, message } = await ctx.requestApproval({ name: String(action.name), input: action.args, ...question });
        return decision === "allow" ? { type: "approve" } : { type: "reject", ...(message === undefined ? {} : { message }) };
      }),
    );
    return { interruptId: interrupt.id, status: "resolved", payload: { decisions } };
  }
  const said = isRecord(value) ? [value.message, value.question, value.prompt].find((text) => typeof text === "string") : value;
  return answerInterrupt(ctx, conversation, { ...interrupt, message: typeof said === "string" ? said : JSON.stringify(value) });
}

/** A person answers in words; the agent's schema may want a number or a yes. */
function typed(value: unknown, property: unknown): unknown {
  const type = isRecord(property) ? property.type : undefined;
  if (Array.isArray(value)) return value.map((item) => typed(item, isRecord(property) ? property.items : undefined));
  if (typeof value !== "string") return value;
  if ((type === "number" || type === "integer") && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  if (type === "boolean" && /^(?:true|yes|false|no)$/i.test(value.trim())) return /^(?:true|yes)$/i.test(value.trim());
  return value;
}
