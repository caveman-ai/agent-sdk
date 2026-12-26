// A stdio MCP server that exits in the middle of a call: `die` never answers, `pid` says which process is serving.
import { createInterface } from "node:readline";

const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
const inputSchema = { type: "object", properties: {} };

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "dies", version: "1" } });
  else if (method === "tools/list") send(id, { tools: [{ name: "die", inputSchema }, { name: "pid", inputSchema }] });
  else if (params.name === "die") process.exit(1);
  else send(id, { content: [{ type: "text", text: String(process.pid) }] });
});
