// A server that drops is connected again on its next call. The call it dropped is never repeated, unless the server
// says it did not run it (an expired HTTP session).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { connectMcp } from "../src/mcp.ts";

const DIES = fileURLToPath(new URL("./fixtures/mcp-dies.mjs", import.meta.url));

test("a stdio server that exits is started again on the next call, once for calls made together", async () => {
  const session = await connectMcp({ dies: { command: process.execPath, args: [DIES] } });
  const [die, pid] = [session.tools.find((tool) => tool.name === "die")!, session.tools.find((tool) => tool.name === "pid")!];
  try {
    const first = (await pid.call({})).text;
    await assert.rejects(die.call({}), /dies stopped before it answered: the call may have taken effect, so check before you repeat it/u);
    const again = await Promise.all([pid.call({}), pid.call({}), pid.call({})]);
    assert.equal(new Set(again.map((result) => result.text)).size, 1, "one new process for all three");
    assert.notEqual(again[0]!.text, first);
    await assert.rejects(die.call({}), /stopped before it answered/u);
    await assert.rejects(pid.call({}, AbortSignal.abort(new Error("stopped by the user"))), /stopped by the user/u);
    assert.notEqual((await pid.call({})).text, again[0]!.text);
  } finally {
    await session.close();
  }
  await assert.rejects(pid.call({}), /dies is closed/u, "a closed session starts nothing");
});

test("a call an HTTP server refuses for an expired session is made again in a new one", async () => {
  const sessions = new Set<string>();
  const ran: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk)).on("end", () => {
      if (request.method !== "POST") return void response.writeHead(405).end();
      const message = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } };
      const sessionId = request.headers["mcp-session-id"] as string | undefined;
      if (message.method !== "initialize" && !sessions.has(sessionId ?? "")) return void response.writeHead(404).end("unknown session");
      if (message.id === undefined) return void response.writeHead(202).end();
      const answer = (result: unknown, headers = {}) =>
        response.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      if (message.method === "initialize") {
        const created = randomUUID();
        sessions.add(created);
        return void answer({ protocolVersion: message.params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "web", version: "1" } }, { "mcp-session-id": created });
      }
      if (message.method === "tools/list") return void answer({ tools: [{ name: "hit", inputSchema: { type: "object", properties: {} } }] });
      ran.push(sessionId!);
      answer({ content: [{ type: "text", text: "ok" }] });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const session = await connectMcp({ web: { type: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` } });
    const hit = session.tools[0]!;
    assert.equal((await hit.call({})).text, "ok");
    sessions.clear();
    assert.equal((await hit.call({})).text, "ok");
    assert.equal(ran.length, 2, "each call ran once");
    assert.notEqual(ran[0], ran[1]);
    await session.close();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
