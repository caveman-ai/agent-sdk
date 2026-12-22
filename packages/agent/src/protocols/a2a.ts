// A2A 1.0 and 0.3 (https://a2a-protocol.org) over JSON-RPC: other agents hand this one a task. A context is a thread and a task
// is one of its turns, so tasks are read back from the thread and nothing about them is kept twice.

import { randomUUID } from "node:crypto";

import type { ThreadRunInput, ThreadRunOutcome } from "../thread-runtime.ts";
import { CavemanError, type Ask, type AskReply, type SessionEvent, type StopReason } from "../types.ts";
import { fromV0_3Params, toV0_3, v0_3CardFields, V0_3_METHODS } from "./a2a-v0_3.ts";
import { createPartAssembler, type RunPart } from "./parts.ts";
import { encodeRun, failureOf, isRecord, jsonResponse, sse, stripTrailingSlashes, type AgentProtocol, type ProtocolHost, type RunEncoder } from "./protocol.ts";
import { approvalReply, askMessage, declined, questionReply, questionSchema } from "./replies.ts";

export const A2A_VERSION = "1.0";

export interface A2aSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tags: ReadonlyArray<string>;
  readonly examples?: ReadonlyArray<string>;
}

export interface A2aOptions {
  readonly name: string;
  readonly description: string;
  /** The agent's own version. */
  readonly version: string;
  /** The public URL of the server's base path; the card tells callers to reach the endpoint under it. */
  readonly url: string;
  /** What it is good at. Default: one skill, from its name and description. */
  readonly skills?: ReadonlyArray<A2aSkill>;
  readonly provider?: { readonly organization: string; readonly url: string };
  /** Set when the server authenticates with a bearer token, so callers know to send one. */
  readonly bearerAuth?: boolean;
  /** Where the endpoint lives under the server's base path. Default `/a2a`. */
  readonly path?: string;
}

const CARD_PATH = "/.well-known/agent-card.json";

type TaskState = "WORKING" | "COMPLETED" | "FAILED" | "CANCELED" | "INPUT_REQUIRED";
type Json = Record<string, unknown>;
/** Spells a 1.0 result the way the caller's version does. */
type Spell = (result: Json) => Json;

/** A JSON-RPC error, with A2A's reason for it when it is one of A2A's own. */
class RpcError extends Error {
  readonly code: number;
  readonly reason: string | undefined;
  constructor(code: number, message: string, reason?: string) {
    super(message);
    this.code = code;
    this.reason = reason;
  }
}

const invalidParams = (message: string) => new RpcError(-32602, message);
const taskNotFound = (id: unknown) => new RpcError(-32001, `Task not found: ${String(id)}`, "TASK_NOT_FOUND");

const rpcError = (id: unknown, failure: RpcError): Json => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: {
    code: failure.code,
    message: failure.message,
    ...(failure.reason === undefined ? {} : { data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: failure.reason, domain: "a2a-protocol.org" }] }),
  },
});

const toRpcError = (failure: unknown): RpcError => {
  if (failure instanceof RpcError) return failure;
  if (!(failure instanceof CavemanError)) throw failure;
  if (failure.code === "thread_not_found") return taskNotFound("in this context");
  return failure.code === "input_invalid" ? invalidParams(failure.message) : new RpcError(-32004, failure.message, "UNSUPPORTED_OPERATION");
};

/** Serves the agent to other agents, with its card at `/.well-known/agent-card.json` for anyone to read. */
export function a2a(options: A2aOptions): AgentProtocol {
  const path = options.path ?? "/a2a";
  return {
    name: "a2a",
    discovery: { [CARD_PATH]: agentCard(options, path) },
    async handle({ request, path: requested, host }) {
      if (requested !== path) return undefined;
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      let body: Record<string, any>;
      try {
        body = await host.json();
      } catch (failure) {
        if (failure instanceof CavemanError && failure.code === "input_invalid") return jsonResponse(rpcError(null, new RpcError(-32700, failure.message)));
        throw failure;
      }
      try {
        if (body.jsonrpc !== "2.0" || typeof body.method !== "string") throw new RpcError(-32600, "Not a JSON-RPC 2.0 request.");
        // A caller that names no version speaks 0.3.
        const version = request.headers.get("a2a-version") || "0.3";
        const spoken = version.split(".").slice(0, 2).join(".");
        const params = isRecord(body.params) ? body.params : {};
        if (spoken === A2A_VERSION) return await call(host, body.id, body.method, params, (result) => result);
        if (spoken === "0.3") return await call(host, body.id, V0_3_METHODS[body.method] ?? body.method, fromV0_3Params(params), toV0_3);
        throw new RpcError(-32009, `This agent speaks A2A ${A2A_VERSION} and 0.3, not ${version}.`, "VERSION_NOT_SUPPORTED");
      } catch (failure) {
        return jsonResponse(rpcError(body.id, toRpcError(failure)));
      }
    },
  };
}

async function call(host: ProtocolHost, id: unknown, method: string, params: Record<string, any>, spell: Spell): Promise<Response> {
  const answer = (result: Json) => jsonResponse({ jsonrpc: "2.0", id, result: spell(result) });
  switch (method) {
    case "SendMessage": {
      const { run, encoder, taskId } = await startRun(host, params);
      const frames = encodeRun(run, encoder);
      if (params.configuration?.returnImmediately === true) {
        await frames.next();
        // How it ends is the task's to say, whenever the caller reads it.
        void drain(frames).catch(() => undefined);
      } else await drain(frames);
      return answer({ task: await readTask(host, taskId, params.configuration?.historyLength) });
    }
    case "SendStreamingMessage": {
      const { run, encoder } = await startRun(host, params);
      return sse(results(id, encodeRun(run, encoder), spell));
    }
    case "GetTask":
      return answer(await readTask(host, params.id, params.historyLength));
    case "CancelTask": {
      const { threadId, turnId, state } = await locate(host, params.id);
      if (state !== "WORKING" && state !== "INPUT_REQUIRED") throw new RpcError(-32002, "The task has already ended.", "TASK_NOT_CANCELABLE");
      await stopTurn(host, threadId, turnId);
      return answer(await readTask(host, params.id));
    }
    case "SubscribeToTask": {
      const { threadId, turnId, state } = await locate(host, params.id);
      if (state !== "WORKING") throw new RpcError(-32004, "Only a working task can be subscribed to.", "UNSUPPORTED_OPERATION");
      return sse(results(id, watchTurn(host, threadId, turnId), spell));
    }
    case "ListTasks":
    case "GetExtendedAgentCard":
    case "CreateTaskPushNotificationConfig":
    case "GetTaskPushNotificationConfig":
    case "ListTaskPushNotificationConfigs":
    case "DeleteTaskPushNotificationConfig":
      throw method.includes("Push")
        ? new RpcError(-32003, "This agent sends no push notifications.", "PUSH_NOTIFICATION_NOT_SUPPORTED")
        : new RpcError(-32004, `${method} is not supported.`, "UNSUPPORTED_OPERATION");
    default:
      throw new RpcError(-32601, `Unknown method: ${method}`);
  }
}

async function drain(frames: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of frames);
}

async function* results(id: unknown, frames: AsyncIterable<Json>, spell: Spell): AsyncGenerator<Json> {
  for await (const result of frames) yield { jsonrpc: "2.0", id, result: spell(result) };
}

/** A task's id says where it is: its thread, then its turn. */
const taskIdOf = (threadId: string, turnId: string): string => `${threadId}~${turnId}`;

const splitTaskId = (id: unknown): { readonly threadId: string; readonly turnId: string } => {
  const at = typeof id === "string" ? id.lastIndexOf("~") : -1;
  if (at <= 0) throw taskNotFound(id);
  return { threadId: (id as string).slice(0, at), turnId: (id as string).slice(at + 1) };
};

async function startRun(host: ProtocolHost, params: Record<string, any>) {
  const message = params.message;
  if (!isRecord(message) || !Array.isArray(message.parts)) throw invalidParams("message.parts is required.");
  const parts: ReadonlyArray<Record<string, any>> = message.parts.filter(isRecord);
  const text = parts.map((part) => (typeof part.text === "string" ? part.text : part.data === undefined ? "" : JSON.stringify(part.data))).filter((part) => part !== "").join("\n");
  if (text === "") throw invalidParams("The message has no text or data part.");

  let input: ThreadRunInput = { text };
  let threadId = typeof message.contextId === "string" && message.contextId !== "" ? message.contextId : `ctx_${randomUUID()}`;
  if (typeof message.taskId === "string" && message.taskId !== "") {
    const task = await locate(host, message.taskId);
    if (message.contextId && message.contextId !== task.threadId) throw invalidParams("contextId is not this task's.");
    if (task.state !== "INPUT_REQUIRED") throw new RpcError(-32004, "The task takes no more messages.", "UNSUPPORTED_OPERATION");
    threadId = task.threadId;
    const data = parts.find((part) => isRecord(part.data))?.data;
    input = { replies: host.runtime.getOpenAsks(threadId).map((ask) => replyTo(ask, text, data)) };
  }
  const run = await host.run(threadId, input);
  return { run, taskId: taskIdOf(threadId, run.turnId), encoder: createA2aEncoder(threadId, run.turnId) };
}

const YES = /^(?:yes|y|approve|approved|allow)[.!]?$/i;

/** One message answers everything the task waits on. An approval needs `{approved: true}` or a plain yes. */
function replyTo(ask: Ask, text: string, data: unknown): AskReply {
  if (ask.kind === "tool") return declined(ask, "This caller cannot run that tool.");
  if (ask.kind === "question") return questionReply(ask, data ?? text);
  const approved = isRecord(data) ? data.approved === true : YES.test(text.trim());
  return approvalReply(ask, approved, approved ? undefined : text);
}

const STATE_OF: Readonly<Record<ThreadRunOutcome["status"], TaskState>> = {
  completed: "COMPLETED",
  requires_action: "INPUT_REQUIRED",
  interrupted: "CANCELED",
  budget_reached: "FAILED",
  failed: "FAILED",
};
const STATE_OF_STOP: Readonly<Record<StopReason, TaskState>> = {
  end_turn: "COMPLETED",
  requires_action: "INPUT_REQUIRED",
  interrupted: "CANCELED",
  budget_reached: "FAILED",
  error: "FAILED",
};

const agentMessage = (threadId: string, taskId: string, parts: ReadonlyArray<Json>): Json => ({ messageId: `msg_${randomUUID()}`, contextId: threadId, taskId, role: "ROLE_AGENT", parts });

const status = (state: TaskState, message?: Json, at = new Date().toISOString()): Json => ({ state: `TASK_STATE_${state}`, timestamp: at, ...(message === undefined ? {} : { message }) });

/** What the task needs from its caller: in words, and as data another agent can act on. */
const askParts = (asks: ReadonlyArray<Ask>): ReadonlyArray<Json> =>
  asks.flatMap((ask): ReadonlyArray<Json> => {
    if (ask.kind === "tool") return [{ text: `Waiting on the caller's tool ${ask.name}.` }];
    const schema = ask.kind === "question" ? questionSchema(ask) : { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] };
    return [
      { text: askMessage(ask) },
      { data: { kind: ask.kind, ...(ask.kind === "approval" ? { tool: ask.name, input: ask.input } : {}), response_schema: schema }, mediaType: "application/json" },
    ];
  });

const failureText = (outcome: ThreadRunOutcome): string => (outcome.status === "budget_reached" ? "The agent's budget was reached." : failureOf(outcome).message);

function createA2aEncoder(threadId: string, turnId: string): RunEncoder<Json> {
  const taskId = taskIdOf(threadId, turnId);
  const ids = { taskId, contextId: threadId };
  const parts = createPartAssembler(turnId);

  const opened = new Set<string>();

  const artifact = (id: string, text: string, lastChunk: boolean): Json => {
    const append = opened.has(id);
    opened.add(id);
    return { artifactUpdate: { ...ids, artifact: { artifactId: id, name: "response", parts: [{ text }] }, append, lastChunk } };
  };

  const encode = (part: RunPart): ReadonlyArray<Json> => {
    switch (part.type) {
      case "text-delta":
        return [artifact(part.id, part.delta, false)];
      case "text-end":
        // Says only that the text is whole: a chunk must carry a part, so it carries an empty one.
        return [artifact(part.id, "", true)];
      case "tool-call":
        return [{ statusUpdate: { ...ids, status: status("WORKING", agentMessage(threadId, taskId, [{ text: `Using ${part.name}.` }])) } }];
      default:
        return [];
    }
  };

  return {
    start: () => [{ task: { id: taskId, contextId: threadId, status: status("WORKING"), artifacts: [], history: [] } }],
    event: (event) => parts.push(event).flatMap(encode),
    end: (outcome) => {
      const state = STATE_OF[outcome.status];
      const said = state === "INPUT_REQUIRED" ? askParts(outcome.asks) : state === "FAILED" ? [{ text: failureText(outcome) }] : undefined;
      return [...parts.close().flatMap(encode), { statusUpdate: { ...ids, status: status(state, said === undefined ? undefined : agentMessage(threadId, taskId, said)) } }];
    },
  };
}

/** The events of one turn, and what they say of it. */
async function locate(host: ProtocolHost, id: unknown) {
  const { threadId, turnId } = splitTaskId(id);
  const events = (await host.owns(threadId).catch(() => false)) ? await host.runtime.getEventsAfter(threadId, 0) : [];
  const begins = events.findIndex((event) => event.type === "turn.started" && event.data.turn_id === turnId);
  if (begins === -1) throw taskNotFound(id);
  // A turn's own message comes just before it starts.
  const ends = events.findIndex((event, i) => i > begins && event.type === "turn.terminal" && event.data.turn_id === turnId);
  const turn = events.slice(Math.max(0, begins - 1), ends === -1 ? undefined : ends + 1);
  const terminal = ends === -1 ? undefined : (events[ends] as Extract<SessionEvent, { type: "turn.terminal" }>);
  const asks = terminal === undefined ? host.runtime.getOpenAsks(threadId) : [];
  const state: TaskState = terminal !== undefined ? STATE_OF_STOP[terminal.data.stop_reason] : asks.length > 0 ? "INPUT_REQUIRED" : "WORKING";
  return { threadId, turnId, turn, asks, state };
}

async function readTask(host: ProtocolHost, id: unknown, historyLength?: unknown): Promise<Json> {
  const { threadId, turnId, turn, asks, state } = await locate(host, id);
  const taskId = taskIdOf(threadId, turnId);
  const artifacts: Json[] = [];
  const history: Json[] = [];
  let failure: string | undefined;
  const parts = createPartAssembler(turnId);
  for (const event of turn) {
    if (event.type === "user.message") history.push({ messageId: event.data.input_id ?? `seq_${event.seq}`, contextId: threadId, taskId, role: "ROLE_USER", parts: [{ text: event.data.text }] });
    if (event.type === "session.error") failure = event.data.message;
    for (const part of parts.push(event)) {
      if (part.type === "text-end") artifacts.push({ artifactId: part.id, name: "response", parts: [{ text: part.text }] });
    }
  }
  const said = state === "INPUT_REQUIRED" ? askParts(asks) : state === "FAILED" ? [{ text: failure ?? "The agent's turn failed." }] : undefined;
  return {
    id: taskId,
    contextId: threadId,
    status: status(state, said === undefined ? undefined : agentMessage(threadId, taskId, said), turn.at(-1)?.created_at),
    artifacts,
    history: typeof historyLength === "number" ? (historyLength <= 0 ? [] : history.slice(-historyLength)) : history,
  };
}

/** Resolves once `turnId` has ended. */
function turnEnd(host: ProtocolHost, threadId: string, turnId: string): { readonly ended: Promise<void>; readonly stop: () => void } {
  let done!: () => void;
  const ended = new Promise<void>((resolve) => (done = resolve));
  const stop = host.runtime.subscribe(threadId, (event) => {
    if (event.type === "turn.terminal" && event.data.turn_id === turnId) done();
  });
  return { ended, stop };
}

async function stopTurn(host: ProtocolHost, threadId: string, turnId: string): Promise<void> {
  const { ended, stop } = turnEnd(host, threadId, turnId);
  try {
    await host.runtime.interrupt(threadId);
    if ((await locate(host, taskIdOf(threadId, turnId))).state === "WORKING") await ended;
  } finally {
    stop();
  }
}

/** The task as it stands, then its end: a second reader does not take the run from the first. */
async function* watchTurn(host: ProtocolHost, threadId: string, turnId: string): AsyncGenerator<Json> {
  const taskId = taskIdOf(threadId, turnId);
  let changed!: () => void;
  let change = new Promise<void>((resolve) => (changed = resolve));
  const stop = host.runtime.subscribe(threadId, (event) => {
    if (event.type === "turn.terminal" || event.type === "requires_action") changed();
  });
  try {
    let task = await readTask(host, taskId);
    yield { task };
    while ((task.status as Json).state === "TASK_STATE_WORKING") {
      await change;
      change = new Promise<void>((resolve) => (changed = resolve));
      task = await readTask(host, taskId);
    }
    for (const artifact of task.artifacts as Json[]) yield { artifactUpdate: { taskId, contextId: threadId, artifact, append: false, lastChunk: true } };
    yield { statusUpdate: { taskId, contextId: threadId, status: task.status } };
  } finally {
    stop();
  }
}

function agentCard(options: A2aOptions, path: string): Json {
  const url = `${stripTrailingSlashes(options.url)}${path}`;
  return {
    name: options.name,
    description: options.description,
    version: options.version,
    supportedInterfaces: [A2A_VERSION, "0.3"].map((protocolVersion) => ({ url, protocolBinding: "JSONRPC", protocolVersion })),
    ...v0_3CardFields(url, options.bearerAuth === true),
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain"],
    skills: options.skills ?? [{ id: options.name, name: options.name, description: options.description, tags: ["agent"] }],
    ...(options.bearerAuth === true
      ? { securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" }, type: "http", scheme: "bearer" } }, securityRequirements: [{ schemes: { bearer: { list: [] } } }] }
      : {}),
  };
}
