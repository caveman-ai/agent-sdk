// A model that follows a script, streamed the way a provider streams, and a server around the agent it plays.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import type { HarnessModel, HarnessStreamFn } from "@caveman-ai/harness";
import { createAgentServer, createInProcessBackend, createThreadRuntime, defineAgent, tool, type AgentDefinition, type AgentServerOptions, type InProcessBackendOptions, type ThreadBackend } from "../../src/index.ts";

export const MODEL = {
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 200_000,
  maxTokens: 8192,
} as unknown as HarnessModel;

export interface ScriptedCall {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export interface ScriptedMessage {
  readonly thinking?: string;
  readonly text?: string;
  readonly calls?: ReadonlyArray<ScriptedCall>;
}

/** What one request carried, as text, without the environment note a session opens with. */
export interface SeenRequest {
  readonly tools: ReadonlyArray<string>;
  readonly users: ReadonlyArray<string>;
  readonly results: ReadonlyArray<{ readonly text: string; readonly isError: boolean }>;
}

const halves = (text: string): ReadonlyArray<string> => {
  const middle = Math.ceil(text.length / 2);
  return [text.slice(0, middle), text.slice(middle)].filter((half) => half !== "");
};

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : "";

export function scriptedModel(script: ReadonlyArray<ScriptedMessage>): { readonly stream: HarnessStreamFn; readonly seen: Array<SeenRequest> } {
  const seen: Array<SeenRequest> = [];
  let request = 0;
  const stream = ((_model: unknown, context: any) => {
    const messages: any[] = context.messages ?? [];
    seen.push({
      tools: messages.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []).map((t: any) => t.name) : [])),
      users: messages.filter((m) => m.role === "user").map((m) => textOf(m.content).replace(/^<env>[\s\S]*?<\/env>\s*/, "")),
      results: messages.filter((m) => m.role === "toolResult").map((m) => ({ text: textOf(m.content), isError: m.isError === true })),
    });
    const said = script[request++] ?? { text: "Done." };
    const content = [
      ...(said.thinking === undefined ? [] : [{ type: "thinking", thinking: said.thinking }]),
      ...(said.text === undefined ? [] : [{ type: "text", text: said.text }]),
      ...(said.calls ?? []).map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: call.input })),
    ];
    const message = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content,
      usage: { input: 100, output: 20, cacheRead: 40, cacheWrite: 10, totalTokens: 170, cost: { input: 0.0003, output: 0.0003, cacheRead: 0, cacheWrite: 0, total: 0.0006 } },
      stopReason: (said.calls ?? []).length > 0 ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    const events: any[] = [{ type: "start", partial: message }];
    for (const [contentIndex, block] of content.entries() as IterableIterator<[number, any]>) {
      const [type, text] = block.type === "thinking" ? ["thinking_delta", block.thinking] : block.type === "text" ? ["text_delta", block.text] : ["toolcall_delta", JSON.stringify(block.arguments)];
      for (const delta of halves(text)) events.push({ type, contentIndex, delta, partial: message });
    }
    events.push({ type: "done", reason: message.stopReason, message });
    return {
      async *[Symbol.asyncIterator]() {
        for (const event of events) {
          await new Promise((resolve) => setImmediate(resolve));
          yield event;
        }
      },
      result: async () => message,
    };
  }) as unknown as HarnessStreamFn;
  return { stream, seen };
}

export const lookupInvoice = tool(
  "lookup_invoice",
  "Find an invoice by id",
  { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async ({ id }: { id: string }) => ({ id, status: "paid" }),
);

/** Counts its own runs: an approval test is about the call that must not happen. */
export function refundTool(): { readonly tool: ReturnType<typeof tool<{ id: string }>>; readonly refunded: Array<string> } {
  const refunded: Array<string> = [];
  return {
    refunded,
    tool: tool(
      "issue_refund",
      "Refund an invoice",
      { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      async ({ id }: { id: string }) => {
        refunded.push(id);
        return { refunded: true, id };
      },
      { gate: { risk: "high", summary: (input) => `Refund invoice ${(input as { id: string }).id}?` } },
    ),
  };
}

export const billing = (tools: AgentDefinition["tools"] = [lookupInvoice]): AgentDefinition =>
  defineAgent({ name: "billing", description: "Answers billing questions.", instructions: "Answer billing questions.", tools });

export const scriptedBackend = (
  script: ReadonlyArray<ScriptedMessage>,
  agent: AgentDefinition = billing(),
  options: Pick<InProcessBackendOptions, "loadout"> = {},
) => {
  const { stream, seen } = scriptedModel(script);
  return { backend: createInProcessBackend({ agent, model: MODEL, stream, ...options }), seen };
};

/** A server for as long as the test runs. Options that name its address are made from it. */
export async function serve(t: TestContext, backend: ThreadBackend, options: Omit<AgentServerOptions, "runtime"> | ((url: string) => Omit<AgentServerOptions, "runtime">)) {
  const runtime = createThreadRuntime({ backend, coalesceMs: 0 });
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createAgentServer({ runtime, ...(typeof options === "function" ? options(url) : options) }).nodeHandler);
  t.after(async () => {
    await runtime.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { runtime, url };
}

export async function until(what: string, holds: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
