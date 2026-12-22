// The agent as an MCP server (streamable HTTP): a tool to give it work and a tool to answer what it asks. Any MCP client
// can hand work to a Caveman agent this way, whatever framework it was built with.

import { randomUUID } from "node:crypto";

import { isValidToolName } from "../tool.ts";
import type { ThreadRun, ThreadRunInput, ThreadRunOutcome } from "../thread-runtime.ts";
import { CavemanError, type Ask, type AskReply, type QuestionAsk } from "../types.ts";
import { invalid, isRecord, jsonResponse, sse, type AgentProtocol, type ProtocolHost } from "./protocol.ts";
import { approvalReply, askMessage, declined, lateReply, questionReply } from "./replies.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;

export interface McpServerOptions {
  /** The tool's name: letters, digits, `_` and `-`. */
  readonly name: string;
  /** What the agent does and when to use it: the calling model reads this. */
  readonly description: string;
  readonly version?: string;
  /** Where the endpoint lives under the server's base path. Default `/mcp`. */
  readonly path?: string;
}

type Json = Record<string, unknown>;

const error = (id: unknown, code: number, message: string): Json => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    thread_id: { type: "string", description: "Pass it back to go on with this conversation." },
    status: { type: "string", enum: ["completed", "requires_action", "interrupted", "budget_reached", "failed"] },
    text: { type: "string" },
    asks: { type: "array", items: { type: "object" }, description: "What the agent waits on, each with its ask_id." },
  },
  required: ["thread_id", "status", "text"],
} as const;

/** Serves the agent as MCP tools: `<name>` and `<name>_answer`. */
export function mcp(options: McpServerOptions): AgentProtocol {
  const path = options.path ?? "/mcp";
  const answerName = `${options.name}_answer`;
  if (!isValidToolName(answerName)) throw invalid(`MCP tool name ${JSON.stringify(options.name)} is not a valid tool name.`);
  /** Calls still running, by session and request, for `notifications/cancelled` to stop. */
  const inFlight = new Map<string, AbortController>();

  const tools = [
    {
      name: options.name,
      description: options.description,
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", description: "The task or message for the agent." },
          thread_id: { type: "string", description: "Continue an earlier conversation. Omit to start one." },
        },
        required: ["message"],
      },
      outputSchema: OUTPUT_SCHEMA,
    },
    {
      name: answerName,
      description: `Answer what ${options.name} asked when it returned status "requires_action". Give every ask in "asks" one answer. Approve only what the user approved.`,
      inputSchema: {
        type: "object",
        properties: {
          thread_id: { type: "string" },
          answers: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ask_id: { type: "string" },
                approved: { type: "boolean", description: "For an approval." },
                text: { type: "string", description: "For a question, or why an approval is refused." },
                answers: { type: "object", description: "For several questions asked together: each one's answer by its id, a string or a list of them." },
              },
              required: ["ask_id"],
            },
          },
        },
        required: ["thread_id", "answers"],
      },
      outputSchema: OUTPUT_SCHEMA,
    },
  ];

  const toRun = (host: ProtocolHost, name: unknown, args: Record<string, any>, signal: AbortSignal): Promise<ThreadRun> => {
    if (name === options.name) {
      if (typeof args.message !== "string" || args.message.trim() === "") throw invalid("message is required.");
      return host.run(typeof args.thread_id === "string" && args.thread_id !== "" ? args.thread_id : `mcp_${randomUUID()}`, { text: args.message, signal });
    }
    if (typeof args.thread_id !== "string" || !Array.isArray(args.answers) || !args.answers.every(isRecord)) throw invalid("thread_id and answers are required.");
    const threadId = args.thread_id;
    const answers: ReadonlyArray<Record<string, any>> = args.answers;
    return host.assertOwned(threadId).then(() => host.run(threadId, { ...answersFor(host.runtime.getOpenAsks(threadId), answers), signal }));
  };

  async function* callTool(host: ProtocolHost, id: unknown, params: Record<string, any>, key: string): AsyncGenerator<Json> {
    const controller = new AbortController();
    inFlight.set(key, controller);
    try {
      const run = await toRun(host, params.name, isRecord(params.arguments) ? params.arguments : {}, controller.signal);
      const progressToken = params._meta?.progressToken;
      let progress = 0;
      for await (const event of run.events) {
        if (progressToken === undefined || event.type !== "agent.tool_use") continue;
        yield { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: (progress += 1), message: `Using ${event.data.name}` } };
      }
      yield { jsonrpc: "2.0", id, result: toolResult(run.threadId, await run.outcome) };
    } catch (failure) {
      if (!(failure instanceof CavemanError)) throw failure;
      // A tool's own failure is a result the calling model reads and can act on.
      yield { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: failure.message }], isError: true } };
    } finally {
      inFlight.delete(key);
    }
  }

  return {
    name: "mcp",
    async handle({ request, path: requested, host }) {
      if (requested !== path) return undefined;
      const origin = request.headers.get("origin");
      // MCP has servers refuse pages they do not know. Requests that are not a browser's carry no origin.
      if (origin !== null && !host.allowsOrigin(origin)) return jsonResponse(error(null, -32600, "This origin is not allowed."), 403);
      // No stream of its own to open and no session to end: every answer comes on the request that asked.
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      const version = request.headers.get("mcp-protocol-version");
      if (version !== null && !(VERSIONS as ReadonlyArray<string>).includes(version)) return jsonResponse(error(null, -32600, `Unsupported MCP version ${version}.`), 400);

      const message = await host.json();
      if (message.jsonrpc !== "2.0" || typeof message.method !== "string") return jsonResponse(error(message.id, -32600, "Not a JSON-RPC 2.0 request."), 400);
      const session = request.headers.get("mcp-session-id") ?? "";
      const params = isRecord(message.params) ? message.params : {};
      if (message.id === undefined) {
        if (message.method === "notifications/cancelled" && session !== "") inFlight.get(`${session}:${JSON.stringify(params.requestId)}`)?.abort();
        return new Response(null, { status: 202 });
      }
      const answer = (result: unknown, headers: Readonly<Record<string, string>> = {}) => jsonResponse({ jsonrpc: "2.0", id: message.id, result }, 200, headers);
      switch (message.method) {
        case "initialize":
          return answer(
            {
              protocolVersion: (VERSIONS as ReadonlyArray<unknown>).includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
              capabilities: { tools: {} },
              serverInfo: { name: options.name, version: options.version ?? "1.0.0" },
            },
            { "mcp-session-id": randomUUID() },
          );
        case "ping":
          return answer({});
        case "tools/list":
          return answer({ tools });
        case "tools/call":
          if (params.name !== options.name && params.name !== answerName) return jsonResponse(error(message.id, -32602, `Unknown tool: ${String(params.name)}`));
          // A caller with no session cannot be told from another that chose the same request id, so it gets its own key.
          return sse(callTool(host, message.id, params, `${session || randomUUID()}:${JSON.stringify(message.id)}`));
        default:
          return jsonResponse(error(message.id, -32601, `Unknown method: ${message.method}`));
      }
    },
  };
}

/** The calling model's answer to a question. A mistake in it is one it can put right, so it is told, and the ask stays open. */
function answerTo(ask: QuestionAsk, { text, answers }: Record<string, any>): AskReply {
  if (answers === undefined) return questionReply(ask, text ?? "");
  const ids = (ask.questions ?? []).map(({ id }) => id);
  if (ids.length === 0) throw invalid(`Ask ${ask.ask_id} is one question: answer it with "text".`);
  const given = isRecord(answers) ? Object.keys(answers) : [];
  if (given.length === 0 || !given.every((id) => ids.includes(id))) throw invalid(`"answers" for ask ${ask.ask_id} takes answers by question id: ${ids.join(", ")}.`);
  return questionReply(ask, { answers, ...(typeof text === "string" ? { text } : {}) });
}

function answersFor(asks: ReadonlyArray<Ask>, answers: ReadonlyArray<Record<string, any>>): ThreadRunInput {
  const open = new Map(asks.map((ask) => [ask.ask_id, ask]));
  return {
    replies: answers.map((answer): AskReply => {
      const ask = open.get(answer.ask_id);
      if (ask === undefined) return lateReply(String(answer.ask_id));
      if (ask.kind === "tool") return declined(ask, "This caller cannot run that tool.");
      return ask.kind === "approval" ? approvalReply(ask, answer.approved === true, answer.text) : answerTo(ask, answer);
    }),
  };
}

function toolResult(threadId: string, outcome: ThreadRunOutcome): Json {
  const asks = outcome.asks.map((ask) =>
    ask.kind === "tool"
      ? { ask_id: ask.ask_id, kind: ask.kind, tool: ask.name, input: ask.input }
      : ask.kind === "approval"
        ? { ask_id: ask.ask_id, kind: ask.kind, question: askMessage(ask), tool: ask.name, input: ask.input }
        : { ask_id: ask.ask_id, kind: ask.kind, question: ask.question, options: ask.options, questions: ask.questions },
  );
  const structured = { thread_id: threadId, status: outcome.status, text: outcome.status === "failed" ? (outcome.error?.message ?? "The agent's turn failed.") : outcome.text, ...(asks.length === 0 ? {} : { asks }) };
  // Clients that do not read structured content still need the thread and the asks.
  return { content: [{ type: "text", text: outcome.status === "completed" ? `${outcome.text}\n\n(thread_id: ${threadId})` : JSON.stringify(structured) }], structuredContent: structured, isError: outcome.status === "failed" };
}
