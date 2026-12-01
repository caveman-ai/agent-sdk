import test from "node:test";
import assert from "node:assert/strict";
import { Caveman, defineAgent } from "../src/index.ts";

function sseResponse(events: ReadonlyArray<{ seq: number; type: string; data: Record<string, unknown> }>): Response {
  const payload = events.map((ev) => `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`).join("");
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("Caveman.run executes a repo-less pooled agent on Cloud", async () => {
  const seen: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    seen.push({ method, path: url.pathname, ...(body === undefined ? {} : { body }) });

    if (method === "GET" && url.pathname === "/api/v1/code/agents") {
      return Response.json({ agents: [] });
    }
    if (method === "POST" && url.pathname === "/api/v1/code/agents") {
      return Response.json({ id: "agt_01", name: "triage", version: 1 }, { status: 201 });
    }
    if (method === "POST" && url.pathname === "/api/v1/code/sessions") {
      return Response.json({ id: "ses_01", status: "starting" }, { status: 201 });
    }
    if (method === "GET" && url.pathname === "/api/v1/code/sessions/ses_01/events/stream") {
      return sseResponse([
        { seq: 1, type: "agent.message", created_at: "2026-11-30T00:00:00Z", data: { text: "Pooled hello" } },
        { seq: 2, type: "session.usage", created_at: "2026-11-30T00:00:01Z", data: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 0, cost_usd: 0.0001 } },
        { seq: 3, type: "session.status", created_at: "2026-11-30T00:00:02Z", data: { status: "terminated", stop_reason: "end_turn" } },
      ]);
    }
    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  };

  const client = new Caveman({ apiKey: "cave_live_test", cloudUrl: "https://api.example.test", fetch: fakeFetch });
  const agent = defineAgent({
    name: "triage",
    computer: "none",
    instructions: "Answer concisely.",
  });
  const result = await client.run({ agent, task: "Say hello", budget: { usd: 0.25 } });

  assert.equal(result.text, "Pooled hello");
  assert.equal(result.stopReason, "end_turn");
  const startReq = seen.find((r) => r.method === "POST" && r.path === "/api/v1/code/sessions");
  assert.ok(startReq, "expected POST /api/v1/code/sessions");
  assert.equal("repo" in (startReq.body ?? {}), false, "repo must be omitted for repo-less pooled sessions");
  assert.equal(startReq.body?.budget_usd, 0.25);
});

test("Caveman.run invokes a live Cloud deployment by name with subject bindings", async () => {
  const seen: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    seen.push({ method, path: url.pathname, ...(body === undefined ? {} : { body }) });

    if (method === "POST" && url.pathname === "/api/v1/code/deployments/e2e-smoke-agent/sessions") {
      return Response.json({ id: "ses_dep_01", status: "starting" }, { status: 201 });
    }
    if (method === "GET" && url.pathname === "/api/v1/code/sessions/ses_dep_01/events/stream") {
      return sseResponse([
        { seq: 1, type: "agent.message", created_at: "2026-11-30T00:00:00Z", data: { text: "Deployment reply" } },
        { seq: 2, type: "session.status", created_at: "2026-11-30T00:00:01Z", data: { status: "terminated", stop_reason: "end_turn" } },
      ]);
    }
    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  };

  const client = new Caveman({ apiKey: "cave_live_test", cloudUrl: "https://api.example.test", fetch: fakeFetch });
  const result = await client.run({
    deployment: "e2e-smoke-agent",
    task: "Check status",
    subject: { customer: "acme" },
    budget: { usd: 0.1 },
  });

  assert.equal(result.text, "Deployment reply");
  assert.equal(result.stopReason, "end_turn");
  const depReq = seen.find((r) => r.method === "POST" && r.path === "/api/v1/code/deployments/e2e-smoke-agent/sessions");
  assert.ok(depReq, "expected POST /api/v1/code/deployments/e2e-smoke-agent/sessions");
  assert.deepEqual(depReq.body?.subject, { customer: "acme" });
  assert.equal(depReq.body?.budget_usd, 0.1);
});

test("Caveman rejects ambiguous or missing deployment/agent options", async () => {
  const cloud = new Caveman({ apiKey: "cave_live_test", cloudUrl: "https://api.example.test" });
  await assert.rejects(
    () => cloud.run({ deployment: "dep-1", agent: "agt-1", task: "x" }),
    (err: { code?: string }) => err.code === "usage",
  );
  await assert.rejects(
    () => cloud.run({ deployment: "dep-1", model: "fast", task: "x" }),
    (err: { code?: string }) => err.code === "usage",
  );
  await assert.rejects(
    () => cloud.run({ deployment: "dep-1", escalate: ["frontier"], task: "x" }),
    (err: { code?: string }) => err.code === "usage",
  );
  await assert.rejects(
    () => cloud.run({ agent: "agt-1", subject: { customer: "acme" }, task: "x" }),
    (err: { code?: string }) => err.code === "usage",
  );
  await assert.rejects(
    () => cloud.run({ task: "x" }),
    (err: { code?: string }) => err.code === "agent_required",
  );

  const local = new Caveman();
  await assert.rejects(
    () => local.run({ deployment: "dep-1", task: "x" }),
    (err: { code?: string }) => err.code === "usage",
  );
  await assert.rejects(
    () => local.run({ agent: "agt-1", subject: { customer: "acme" }, task: "x" }),
    (err: { code?: string }) => err.code === "usage",
  );
});
