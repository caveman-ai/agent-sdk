// A thread's id comes from the client, so who may use it cannot.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentServer, createThreadRuntime, JsonlThreadStore, type AgentServer, type AgentServerOptions, type ThreadStore } from "../src/index.ts";
import { a2a, agUi, aiSdk, mcp } from "../src/protocols/index.ts";
import { billing, refundTool, scriptedBackend, serve } from "./support/scripted-agent.ts";

const PEOPLE: Readonly<Record<string, string>> = { "Bearer ada-key": "ada", "Bearer bob-key": "bob" };

const serverOf = (script: Parameters<typeof scriptedBackend>[0], agent = billing(), store?: ThreadStore, options: Pick<AgentServerOptions, "allowedOrigins"> = {}) => {
  const runtime = createThreadRuntime({ backend: scriptedBackend(script, agent).backend, coalesceMs: 0, ...(store === undefined ? {} : { store }) });
  const server = createAgentServer({
    ...options,
    runtime,
    authenticate: (request) => {
      const owner = PEOPLE[request.headers.get("authorization") ?? ""];
      return owner === undefined ? null : { owner };
    },
    protocols: [agUi(), aiSdk(), mcp({ name: "billing", description: "Billing." }), a2a({ name: "billing", description: "Billing.", version: "1.0.0", url: "https://agents.example" })],
  });
  return { runtime, server };
};

const as = (server: AgentServer, who: string) => async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const response = await server.fetch(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${who}-key`, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  return { status: response.status, text: await response.text() };
};

const chat = (id: string, text: string) => ({ id, messages: [{ id: "1", role: "user", parts: [{ type: "text", text }] }] });
const agUiRun = (threadId: string, text: string) => ({ threadId, runId: "r", messages: [{ id: "1", role: "user", content: text }] });

test("an unknown caller is refused before anything is read", async () => {
  const { server } = serverOf([]);
  for (const path of ["/ag-ui", "/ai-sdk", "/mcp", "/a2a", "/threads"]) assert.equal((await as(server, "eve")("POST", path, "not json")).status, 401, path);
});

test("another person's thread does not exist, over every protocol and route", async () => {
  const { server, runtime } = serverOf([{ text: "Ada's secret." }, { text: "Never." }]);
  const [ada, bob] = [as(server, "ada"), as(server, "bob")];
  assert.match((await ada("POST", "/ai-sdk", chat("shared", "Hi"))).text, /"finishReason":"stop"/);
  const turnId = ((await runtime.getEventsAfter("shared", 0)).find((event) => event.type === "turn.started") as any).data.turn_id;
  const before = (await runtime.getEventsAfter("shared", 0)).length;

  assert.equal((await bob("POST", "/ai-sdk", chat("shared", "Hi"))).status, 404);
  assert.match((await bob("POST", "/ag-ui", agUiRun("shared", "Hi"))).text, /"code":"thread_not_found"/);
  const rpc = (method: string, params: unknown) => ({ jsonrpc: "2.0", id: 1, method, params });
  assert.match((await bob("POST", "/mcp", rpc("tools/call", { name: "billing", arguments: { message: "Hi", thread_id: "shared" } }))).text, /not found/i);
  assert.match((await bob("POST", "/mcp", rpc("tools/call", { name: "billing_answer", arguments: { thread_id: "shared", answers: [] } }))).text, /not found/i);
  const a2aVersion = { "a2a-version": "1.0" };
  assert.match((await bob("POST", "/a2a", rpc("GetTask", { id: `shared~${turnId}` }), a2aVersion)).text, /-32001/);
  assert.match((await bob("POST", "/a2a", rpc("CancelTask", { id: `shared~${turnId}` }), a2aVersion)).text, /-32001/);
  assert.match((await bob("POST", "/a2a", rpc("SendMessage", { message: { contextId: "shared", parts: [{ text: "Hi" }] } }), a2aVersion)).text, /-32001/);
  for (const path of ["", "/snapshot", "/history?beforeSeq=9", "/events"]) assert.equal((await bob("GET", `/threads/shared${path}`)).status, 404, path);
  assert.equal((await bob("POST", "/threads/shared/messages", { text: "Hi" })).status, 404);
  assert.equal((await bob("DELETE", "/threads/shared")).status, 404);
  assert.deepEqual(JSON.parse((await bob("GET", "/threads")).text), { threads: [] });

  assert.equal((await runtime.getEventsAfter("shared", 0)).length, before, "none of it reached the thread");
  assert.equal((await ada("GET", "/threads/shared/snapshot")).status, 200);
});

test("another person cannot approve what a thread asks", async () => {
  const refund = refundTool();
  const { server, runtime } = serverOf([{ calls: [{ id: "c1", name: "issue_refund", input: { id: "1" } }] }], billing([refund.tool]));
  await as(server, "ada")("POST", "/ag-ui", agUiRun("t1", "Refund 1"));
  const [ask] = runtime.getOpenAsks("t1");
  const bob = as(server, "bob");
  await bob("POST", "/ag-ui", { ...agUiRun("t1", "x"), resume: [{ interruptId: ask!.ask_id, status: "resolved", payload: { approved: true } }] });
  await bob("POST", "/threads/t1/actions", { action: "approval", askId: ask!.ask_id, decision: "allow" });
  assert.equal(runtime.getOpenAsks("t1").length, 1);
  assert.deepEqual(refund.refunded, []);
  await runtime.close();
});

test("a caller cannot name another owner", async () => {
  const { server } = serverOf([]);
  assert.equal((await as(server, "bob")("POST", "/threads", { id: "planted", metadata: { owner: "ada" } })).status, 201);
  assert.equal((await as(server, "ada")("GET", "/threads/planted")).status, 404);
});

test("a body over the limit is refused", async () => {
  const runtime = createThreadRuntime({ backend: scriptedBackend([]).backend });
  const server = createAgentServer({ runtime, protocols: [aiSdk()], maxBodyBytes: 1024 });
  const response = await server.fetch(new Request("http://x/ai-sdk", { method: "POST", body: JSON.stringify(chat("t", "x".repeat(4096))) }));
  assert.equal(response.status, 413);
});

test("two first requests for one new thread make it once, for whoever was first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "caveman-owner-test-"));
  try {
    const { runtime, server } = serverOf([{ text: "Hello." }, { text: "Hello." }], billing(), new JsonlThreadStore({ dir }));
    const [ada, bob] = await Promise.all([as(server, "ada")("POST", "/ai-sdk", chat("new", "Hi")), as(server, "bob")("POST", "/ai-sdk", chat("new", "Hi"))]);
    assert.deepEqual([ada!.status, bob!.status].sort(), [200, 404]);
    assert.equal((await runtime.getThread("new"))!.metadata!.owner, ada!.status === 200 ? "ada" : "bob");
    const again = await Promise.all([1, 2].map(() => as(server, "ada")("POST", "/ai-sdk", chat("twice", "Hi"))));
    assert.deepEqual(again.map(({ status }) => status).sort(), [200, 409], "one run at a time");
    assert.equal((await as(server, "ada")("POST", "/threads", { id: "twice" })).status, 409);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a page of an allowed origin may ask and read; any other may not", async () => {
  const { server } = serverOf([{ text: "Hello." }], billing(), undefined, { allowedOrigins: ["https://app.example"] });
  const preflight = (origin: string) =>
    server.fetch(new Request("http://x/mcp", { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } }));
  const allowed = await preflight("https://app.example");
  assert.equal(allowed.status, 204, "a preflight carries no credentials");
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://app.example");
  assert.equal(allowed.headers.get("access-control-allow-headers"), "authorization,content-type");
  const other = await preflight("https://other.example");
  assert.equal(other.status, 401);
  assert.equal(other.headers.get("access-control-allow-origin"), null);

  const post = (path: string, origin: string, body: unknown, authorization = "Bearer ada-key") =>
    server.fetch(new Request(`http://x${path}`, { method: "POST", headers: { origin, authorization }, body: JSON.stringify(body) }));
  const chatted = await post("/ai-sdk", "https://app.example", chat("c1", "Hi"));
  assert.equal(chatted.headers.get("access-control-allow-origin"), "https://app.example");
  assert.match(await chatted.text(), /"finishReason":"stop"/);
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  assert.equal((await post("/mcp", "https://app.example", ping)).status, 200);
  assert.equal((await post("/mcp", "https://other.example", ping)).status, 403);
  assert.equal((await post("/mcp", "https://app.example", ping, "Bearer nobody")).status, 401);
});

test("over Node too, an allowed page can read why it was refused", async (t) => {
  const { url } = await serve(t, scriptedBackend([]).backend, {
    allowedOrigins: ["https://app.example"],
    maxBodyBytes: 1024,
    protocols: [aiSdk()],
    authenticate: (request) => {
      if (request.headers.get("authorization") === "broken") throw new Error("The user database is away.");
      return request.headers.get("authorization") === null ? null : { owner: "ada" };
    },
  });
  const status = async (authorization: string | undefined, text: string) => {
    const response = await fetch(`${url}/ai-sdk`, { method: "POST", headers: { origin: "https://app.example", ...(authorization === undefined ? {} : { authorization }) }, body: JSON.stringify(chat("t", text)) });
    assert.equal(response.headers.get("access-control-allow-origin"), "https://app.example", String(response.status));
    const { error } = (await response.json()) as any;
    assert.doesNotMatch(error.message, /database/);
    return [response.status, error.code];
  };
  assert.deepEqual(await status("ada", "x".repeat(4096)), [413, "payload_too_large"]);
  assert.deepEqual(await status(undefined, "Hi"), [401, "unauthorized"]);
  assert.deepEqual(await status("broken", "Hi"), [500, "internal_error"]);
});
