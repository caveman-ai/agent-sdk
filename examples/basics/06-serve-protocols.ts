// 06 — Serve an agent over open protocols: AG-UI (CopilotKit), the AI SDK (useChat) and MCP, on the same threads.
// Run: node --experimental-strip-types examples/basics/06-serve-protocols.ts
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { createAgentServer, createInProcessBackend, createThreadRuntime, defineAgent, tool, type InProcessBackendOptions } from "../../packages/agent/dist/index.js";
import { agUi, aiSdk, mcp } from "../../packages/agent/dist/protocols/index.js";

const refund = tool(
  "issue_refund",
  "Refund an invoice.",
  { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async ({ id }: { id: string }) => ({ refunded: true, id }),
  // The person on the other end of whichever protocol is asked before this runs.
  { gate: { risk: "high", summary: (input) => `Refund invoice ${(input as { id: string }).id}?` } },
);

const billing = defineAgent({
  name: "billing",
  instructions: "Help with billing. Use issue_refund when a customer was charged twice.",
  computer: "none",
  tools: [refund],
});

export function createBillingServer(options: Pick<InProcessBackendOptions, "model" | "stream">) {
  const runtime = createThreadRuntime({ backend: createInProcessBackend({ agent: billing, ...options }) });
  return createAgentServer({
    runtime,
    protocols: [agUi(), aiSdk(), mcp({ name: "billing", description: "Answers billing questions and issues refunds." })],
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createBillingServer({ model: process.env.CAVE_MODEL ?? "anthropic/claude-sonnet-4-6" });
  // Loopback only: give createAgentServer an `authenticate` before anyone else can reach it.
  createServer(server.nodeHandler).listen(8080, "127.0.0.1", () => {
    console.log("AG-UI  http://127.0.0.1:8080/ag-ui\nAI SDK http://127.0.0.1:8080/ai-sdk\nMCP    http://127.0.0.1:8080/mcp");
  });
}
