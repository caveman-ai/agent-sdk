// The Agent Client Protocol v1 (https://agentclientprotocol.com) over stdio: Zed, JetBrains and other editors start the
// agent as a process and talk JSON-RPC to it, one message a line. A session is a thread.

import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import { connectMcp, type McpServerConfig, type McpSession } from "@caveman-ai/harness";
import { objectSchema } from "../client-tools.ts";
import { isValidToolName } from "../tool.ts";
import type { ThreadRuntime, ThreadRunInput, ThreadRunOutcome } from "../thread-runtime.ts";
import { CavemanError, type Ask, type AskReply, type LiveSessionEvent } from "../types.ts";
import { createPartAssembler, type RunPart } from "./parts.ts";
import { failureOf, isRecord } from "./protocol.ts";
import { approvalReply, askCallId, askMessage, declined, questionReply, questionSchema, toolReply } from "./replies.ts";

const PROTOCOL_VERSION = 1;
const UNANSWERED = "The user did not answer. Decide yourself, go on, and say in your final message what you assumed.";

export interface AcpOptions {
  readonly runtime: ThreadRuntime;
  readonly name: string;
  readonly version: string;
  /** Default: this process's stdin and stdout. */
  readonly input?: Readable;
  readonly output?: Writable;
}

type Json = Record<string, any>;

interface Session {
  readonly mcp: McpSession | undefined;
  prompt: AbortController | undefined;
}

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Serves the agent to an editor until the editor closes the connection. The session's folder is on its thread as
 * `metadata.cwd`, for the backend's `env`: `(thread) => new LocalEnv({ cwd: thread.metadata!.cwd! })`. MCP servers the
 * editor brings are connected here, and the agent calls their tools as its caller's.
 */
export async function serveAcp(options: AcpOptions): Promise<void> {
  const { runtime } = options;
  const output = options.output ?? process.stdout;
  const sessions = new Map<string, Session>();
  const waiting = new Map<number, (message: Json) => void>();
  let nextId = 0;
  let hasForms = false;

  const send = (message: Json) => void output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const update = (sessionId: string, value: Json) => send({ method: "session/update", params: { sessionId, update: value } });

  /** Asks the editor, or resolves with nothing once `signal` aborts: it has stopped waiting too. */
  const request = (method: string, params: Json, signal: AbortSignal): Promise<Json | undefined> => {
    const id = nextId++;
    return new Promise((resolve) => {
      const settle = (result: Json | undefined) => {
        waiting.delete(id);
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => settle(undefined);
      if (signal.aborted) return resolve(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
      waiting.set(id, (message) => settle(message.result));
      send({ id, method, params });
    });
  };

  const choose = async (sessionId: string, toolCall: Json, choices: ReadonlyArray<Json>, signal: AbortSignal): Promise<string | undefined> => {
    const answer = await request("session/request_permission", { sessionId, toolCall, options: choices }, signal);
    return answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : undefined;
  };

  const answer = async (sessionId: string, session: Session, ask: Ask, signal: AbortSignal): Promise<AskReply> => {
    if (ask.kind === "tool") {
      const tool = session.mcp?.tools.find((item) => item.qualified === ask.name);
      if (tool === undefined) return toolReply(ask, `No tool ${ask.name}.`, true);
      try {
        const { text, isError } = await tool.call(isRecord(ask.input) ? ask.input : {}, signal);
        return toolReply(ask, text, isError);
      } catch (failure) {
        return toolReply(ask, failure instanceof Error ? failure.message : String(failure), true);
      }
    }
    if (ask.kind === "approval") {
      const toolCall = { toolCallId: askCallId(ask), title: askMessage(ask), status: "pending", rawInput: ask.input };
      const chosen = await choose(sessionId, toolCall, [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }], signal);
      return approvalReply(ask, chosen === "allow");
    }
    if (hasForms) {
      const filled = await request("elicitation/create", { sessionId, toolCallId: ask.tool_use_id, mode: "form", message: askMessage(ask), requestedSchema: questionSchema(ask, { choices: "only" }) }, signal);
      return filled?.action === "accept" ? questionReply(ask, filled.content) : declined(ask, UNANSWERED);
    }
    // An editor without forms can still show a question's options, as the choices of a permission.
    const questions = ask.questions ?? [{ id: "answer", question: ask.question, options: (ask.options ?? []).map((label) => ({ label })) }];
    const answers: Record<string, string> = {};
    for (const { id, question, options: offered = [] } of questions) {
      const chosen = offered.length === 0
        ? undefined
        : await choose(sessionId, { toolCallId: askCallId(ask), title: question, status: "pending" }, offered.map(({ label }) => ({ optionId: label, name: label, kind: "allow_once" })), signal);
      if (chosen === undefined) return declined(ask, UNANSWERED);
      answers[id] = chosen;
    }
    return questionReply(ask, { answers, text: Object.values(answers).join(", ") });
  };

  const prompt = async (sessionId: string, params: Json): Promise<Json> => {
    const session = sessions.get(sessionId);
    if (session === undefined) throw new RpcError(-32602, `Unknown session: ${sessionId}`);
    if (session.prompt !== undefined) throw new RpcError(-32600, "This session is already answering a prompt.");
    const text = promptText(params.prompt);
    if (text === "") throw new RpcError(-32602, "The prompt has no text.");
    const controller = new AbortController();
    session.prompt = controller;
    try {
      const clientTools = (session.mcp?.tools ?? []).filter((tool) => isValidToolName(tool.qualified)).map((tool) => ({ name: tool.qualified, description: tool.description, input_schema: objectSchema(tool.inputSchema) }));
      let input: ThreadRunInput = { text, clientTools };
      for (;;) {
        const run = await runtime.run(sessionId, { ...input, signal: controller.signal });
        const updates = createAcpUpdates(run.turnId);
        for await (const event of run.events) for (const value of updates(event)) update(sessionId, value);
        const outcome = await run.outcome;
        if (outcome.status !== "requires_action") return { stopReason: stopReason(outcome) };
        input = { replies: await Promise.all(outcome.asks.map((ask) => answer(sessionId, session, ask, controller.signal))) };
      }
    } finally {
      session.prompt = undefined;
    }
  };

  const open = async (sessionId: string, params: Json): Promise<void> => {
    const servers = Array.isArray(params.mcpServers) ? params.mcpServers.filter(isRecord) : [];
    // Tolerant: a server that does not start costs its tools, not the session.
    const mcp = servers.length === 0 ? undefined : await connectMcp(Object.fromEntries(servers.map((server) => [server.name, mcpConfig(server)])), { tolerant: true });
    await sessions.get(sessionId)?.mcp?.close();
    sessions.set(sessionId, { mcp, prompt: undefined });
  };

  const handle = async (method: string, params: Json): Promise<unknown> => {
    switch (method) {
      case "initialize":
        hasForms = isRecord(params.clientCapabilities?.elicitation?.form);
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: options.name, version: options.version },
          agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true }, mcpCapabilities: { http: true } },
          authMethods: [],
        };
      case "session/new": {
        if (typeof params.cwd !== "string") throw new RpcError(-32602, "cwd is required.");
        const { id } = await runtime.createThread({ id: `acp_${randomUUID()}`, metadata: { cwd: params.cwd } });
        await open(id, params);
        return { sessionId: id };
      }
      case "session/load": {
        const sessionId = String(params.sessionId);
        if (!(await runtime.getThread(sessionId))) throw new RpcError(-32002, `Unknown session: ${sessionId}`);
        await open(sessionId, params);
        const updates = createAcpUpdates("history");
        for (const event of await runtime.getEventsAfter(sessionId, 0)) {
          if (event.type === "user.message") update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: event.data.text } });
          else for (const value of updates(event)) update(sessionId, value);
        }
        return {};
      }
      case "session/prompt":
        return prompt(String(params.sessionId), params);
      default:
        throw new RpcError(-32601, `Unknown method: ${method}`);
    }
  };

  const receive = async (line: string): Promise<void> => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: "Not JSON." } });
    }
    if (!isRecord(message)) return send({ id: null, error: { code: -32600, message: "Not a JSON-RPC message." } });
    if (typeof message.method !== "string") return waiting.get(message.id)?.(message);
    const params = isRecord(message.params) ? message.params : {};
    if (message.id === undefined) {
      if (message.method === "session/cancel") sessions.get(params.sessionId)?.prompt?.abort();
      return;
    }
    try {
      send({ id: message.id, result: await handle(message.method, params) });
    } catch (failure) {
      const code = failure instanceof RpcError ? failure.code : failure instanceof CavemanError && failure.code === "input_invalid" ? -32602 : -32603;
      send({ id: message.id, error: { code, message: failure instanceof Error ? failure.message : String(failure) } });
    }
  };

  const running = new Set<Promise<void>>();
  for await (const line of createInterface({ input: options.input ?? process.stdin })) {
    if (line.trim() === "") continue;
    const done = receive(line);
    running.add(done);
    void done.finally(() => running.delete(done));
  }
  // The editor is gone: nothing it was asked will be answered.
  for (const session of sessions.values()) session.prompt?.abort();
  await Promise.all(running);
  await Promise.all([...sessions.values()].map((session) => session.mcp?.close()));
}

const mcpConfig = (server: Json): McpServerConfig =>
  server.type === "http"
    ? { type: "http", url: String(server.url), headers: pairs(server.headers) }
    : { command: String(server.command), args: Array.isArray(server.args) ? server.args.map(String) : [], env: pairs(server.env) };

const pairs = (list: unknown): Record<string, string> =>
  Object.fromEntries((Array.isArray(list) ? list : []).filter(isRecord).map(({ name, value }) => [String(name), String(value)]));

/** A prompt's text, with what the editor attached to it named and quoted. */
const promptText = (blocks: unknown): string =>
  (Array.isArray(blocks) ? blocks : [])
    .filter(isRecord)
    .map((block) => {
      if (block.type === "text") return String(block.text ?? "");
      if (block.type === "resource_link") return `[${String(block.name ?? "file")}](${String(block.uri)})`;
      if (block.type === "resource" && typeof block.resource?.text === "string") return `<file uri=${JSON.stringify(block.resource.uri)}>\n${block.resource.text}\n</file>`;
      return "";
    })
    .filter((text) => text !== "")
    .join("\n\n");

function stopReason(outcome: ThreadRunOutcome): string {
  if (outcome.status === "failed") throw new RpcError(-32603, failureOf(outcome).message);
  return outcome.status === "interrupted" ? "cancelled" : outcome.status === "budget_reached" ? "max_turn_requests" : "end_turn";
}

/** One run's events as `session/update` notifications. */
export function createAcpUpdates(turnId: string): (event: LiveSessionEvent) => ReadonlyArray<Json> {
  const parts = createPartAssembler(turnId);
  const text = (value: string) => ({ type: "text", text: value });
  const encode = (part: RunPart): ReadonlyArray<Json> => {
    switch (part.type) {
      case "text-delta":
        return [{ sessionUpdate: "agent_message_chunk", content: text(part.delta), messageId: part.id }];
      case "reasoning-delta":
        return [{ sessionUpdate: "agent_thought_chunk", content: text(part.delta), messageId: part.id }];
      case "tool-start":
        return [{ sessionUpdate: "tool_call", toolCallId: part.id, title: part.name, kind: "other", status: "pending" }];
      case "tool-call":
        return [{ sessionUpdate: "tool_call_update", toolCallId: part.id, status: "in_progress", rawInput: part.input }];
      case "tool-result":
        return [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: part.id,
            status: part.isError ? "failed" : "completed",
            content: part.content.map((item) => ({ type: "content", content: item })),
          },
        ];
      case "event":
        return part.event.type === "plan.updated"
          ? [{ sessionUpdate: "plan", entries: part.event.data.steps.map(({ step, status }) => ({ content: step, status, priority: "medium" })) }]
          : [];
      default:
        return [];
    }
  };
  return (event) => parts.push(event).flatMap(encode);
}
