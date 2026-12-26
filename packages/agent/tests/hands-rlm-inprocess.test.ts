import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryGateProvider,
  defineAgent,
  LocalEnv,
  runInProcess,
  tool,
} from "../src/index.ts";
import type { GateRule } from "../src/harness.ts";
import { resolveSubagentModel } from "../src/inprocess.ts";

const fakeModel = {
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 200000,
  maxTokens: 8192,
};

function makeAssistantMessage(content: Array<Record<string, unknown>>, stopReason: "toolUse" | "stop", costTotal = 0.01) {
  return {
    role: "assistant",
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    content,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: costTotal / 2, output: costTotal / 2, cacheRead: 0, cacheWrite: 0, total: costTotal },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function streamOf(msg: ReturnType<typeof makeAssistantMessage>, delayMs = 0) {
  const first = msg.content[0] as { type: string; text?: string };
  const evs = [
    { type: "start", partial: msg },
    ...(first.type === "text"
      ? [{ type: "text_delta", contentIndex: 0, delta: first.text ?? "", partial: msg }]
      : [
          { type: "toolcall_start", contentIndex: 0, partial: msg },
          { type: "toolcall_end", contentIndex: 0, toolCall: first, partial: msg },
        ]),
    { type: "done", reason: msg.stopReason, message: msg },
  ];
  return {
    async *[Symbol.asyncIterator]() {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      for (const e of evs) yield e;
    },
    result: async () => {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return msg;
    },
  };
}

test("runInProcess wires hands + parallel real child subagents + atomic USD budget cap", async () => {
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "agent-sdk-hand-")));
  writeFileSync(join(repoDir, "README.md"), "service-alpha v1.2\n");
  const repoHand = new LocalEnv({ cwd: repoDir });

  const reviewer = defineAgent({
    name: "reviewer",
    instructions: "Return JSON findings.",
    computer: "none",
  });
  const coordinator = defineAgent({
    name: "coordinator",
    instructions: "Coordinate parallel reads and child reviews.",
    computer: "none",
  });

  const code = `
    const readme = await hands.repo.read({ path: "README.md" });
    const [r1, r2, r3] = await Promise.allSettled([
      subagent("reviewer", "check auth", { json: true, maxCostUsd: 0.06 }),
      subagent("reviewer", "check billing", { json: true, maxCostUsd: 0.06 }),
      subagent("reviewer", "check overflow", { json: true, maxCostUsd: 0.06 }),
    ]);
    const passed = [r1, r2, r3].filter((r) => r.status === "fulfilled").map((r) => r.value.json.area);
    const rejected = [r1, r2, r3].filter((r) => r.status === "rejected").map((r) => String(r.reason.message || r.reason));
    print(JSON.stringify({ readme: readme.trim(), passed, rejectedCount: rejected.length, rejectedMsg: rejected[0] || "" }));
  `;

  let parentTurn = 0;
  let reducedPayload = "";
  const stream = (_model: any, context: any) => {
    const sys = String(context.messages?.[0]?.content ?? "");
    // Child reviewer sessions carry "Return JSON findings." in their system message.
    if (sys.includes("Return JSON findings.")) {
      const userMsg = context.messages.find((m: any) => m.role === "user");
      const text = typeof userMsg?.content === "string"
        ? userMsg.content
        : (userMsg?.content ?? []).map((p: any) => p.text ?? "").join("");
      const area = text.includes("auth") ? "auth" : text.includes("billing") ? "billing" : "other";
      // Hold each child turn briefly so all 3 Promise.allSettled subagents overlap in-flight.
      return streamOf(makeAssistantMessage([{ type: "text", text: JSON.stringify({ area, ok: true }) }], "stop", 0.02), 50);
    }
    parentTurn++;
    if (parentTurn === 1) {
      return streamOf(
        makeAssistantMessage([{ type: "toolCall", id: "tc_prog_1", name: "program", arguments: { code } }], "toolUse"),
      );
    }
    const lastTool = context.messages.at(-1);
    reducedPayload = (lastTool?.content ?? []).map((p: any) => p.text ?? "").join("");
    return streamOf(makeAssistantMessage([{ type: "text", text: "coordination complete" }], "stop"));
  };

  try {
    const res = await runInProcess({
      agent: coordinator,
      task: "Run review across repo hand and child reviewers",
      model: fakeModel,
      stream,
      hands: { repo: repoHand },
      subagents: { reviewer },
      // 0.12 allows 2 concurrent 0.06 reservations and blocks the 3rd atomically before dispatch.
      subagentBudgetUsd: 0.12,
      compaction: { estimator: "dense", keepRecentTurns: 1 },
    });

    assert.equal(res.loadout, "app-code", "computer:'none' with hands/subagents auto-selects app-code");
    assert.equal(res.stop_reason, "end_turn");
    assert.equal(res.text, "coordination complete");
    assert.match(reducedPayload, /"readme":"service-alpha v1\.2"/u);
    assert.match(reducedPayload, /"passed":\["auth","billing"\]/u);
    assert.match(reducedPayload, /"rejectedCount":1/u);
    assert.match(reducedPayload, /subagent budget exceeded/u);
  } finally {
    await repoHand.close();
  }
});

test("subagents omitting maxCostUsd reserve remaining shared budget, multi-step children stop at maxCostUsd, and unpriced models fail closed", async () => {
  const worker = defineAgent({
    name: "worker",
    instructions: "WORKER_AGENT",
    computer: "none",
    tools: [
      tool("noop", "no-op", { type: "object", properties: {} }, async () => "ok"),
    ],
  });
  const coordinator = defineAgent({
    name: "coordinator",
    instructions: "COORDINATOR_AGENT",
    computer: "none",
  });

  // 1. Concurrent children omitting maxCostUsd cannot both start under subagentBudgetUsd; sequential call succeeds after release.
  const code1 = `
    const [a, b] = await Promise.allSettled([
      subagent("worker", "job-a"),
      subagent("worker", "job-b"),
    ]);
    const c = await subagent("worker", "job-c");
    print(JSON.stringify({
      a: a.status === "fulfilled" ? a.value.status : a.reason.message,
      b: b.status === "fulfilled" ? b.value.status : b.reason.message,
      c: c.status,
    }));
  `;
  let turn1 = 0;
  let out1 = "";
  const res1 = await runInProcess({
    agent: coordinator,
    task: "test omitted maxCostUsd",
    model: fakeModel,
    subagents: { worker },
    subagentBudgetUsd: 0.05,
    stream: (_model: any, context: any) => {
      const sys = String(context.messages?.[0]?.content ?? "");
      if (sys.includes("WORKER_AGENT")) {
        return streamOf(makeAssistantMessage([{ type: "text", text: "done" }], "stop"), 50);
      }
      turn1++;
      if (turn1 === 1) {
        return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_1", name: "program", arguments: { code: code1 } }], "toolUse"));
      }
      out1 = (context.messages.at(-1)?.content ?? []).map((p: any) => p.text ?? "").join("");
      return streamOf(makeAssistantMessage([{ type: "text", text: "ok" }], "stop"));
    },
  });
  assert.equal(res1.stop_reason, "end_turn");
  assert.match(out1, /"a":"finished"/u);
  assert.match(out1, /"b":"subagent budget exceeded/u, "second concurrent call without maxCostUsd must not bypass shared cap");
  assert.match(out1, /"c":"finished"/u, "sequential call after first releases reservation succeeds");

  // 2. Multi-step child with maxCostUsd stops at budget_usd instead of running unbounded turns.
  const code2 = `
    const r = await subagent("worker", "loop", { maxCostUsd: 0.0004 });
    print(JSON.stringify({ status: r.status, stopReason: r.stopReason }));
  `;
  let turn2 = 0;
  let workerCalls2 = 0;
  let out2 = "";
  await runInProcess({
    agent: coordinator,
    task: "test child usd stop",
    model: fakeModel,
    subagents: { worker },
    stream: (_model: any, context: any) => {
      const sys = String(context.messages?.[0]?.content ?? "");
      if (sys.includes("WORKER_AGENT")) {
        workerCalls2++;
        // Each message with fakeModel (input=3/M, output=15/M; 100 in + 20 out) costs $0.0006 > $0.0004
        return streamOf(makeAssistantMessage([{ type: "toolCall", id: `w_${workerCalls2}`, name: "noop", arguments: {} }], "toolUse"));
      }
      turn2++;
      if (turn2 === 1) {
        return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_2", name: "program", arguments: { code: code2 } }], "toolUse"));
      }
      out2 = (context.messages.at(-1)?.content ?? []).map((p: any) => p.text ?? "").join("");
      return streamOf(makeAssistantMessage([{ type: "text", text: "ok" }], "stop"));
    },
  });
  assert.equal(workerCalls2, 1, "child must stop after the first request crosses maxCostUsd");
  assert.match(out2, /"status":"stopped"/u);
  assert.match(out2, /"stopReason":"budget_usd"/u);

  // 3. Unpriced model fails closed when a USD cap applies.
  const unpricedModel = { ...fakeModel, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const code3 = `
    let errMsg = "";
    try {
      await subagent("worker", "unpriced", { maxCostUsd: 0.05 });
    } catch (e) {
      errMsg = e.message;
    }
    print(errMsg);
  `;
  let turn3 = 0;
  let out3 = "";
  let workerCalls3 = 0;
  await runInProcess({
    agent: coordinator,
    task: "test unpriced",
    model: unpricedModel,
    subagents: { worker },
    subagentBudgetUsd: 0.1,
    stream: (_model: any, context: any) => {
      const sys = String(context.messages?.[0]?.content ?? "");
      if (sys.includes("WORKER_AGENT")) {
        workerCalls3++;
        return streamOf(makeAssistantMessage([{ type: "text", text: "never" }], "stop"));
      }
      turn3++;
      if (turn3 === 1) {
        return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_3", name: "program", arguments: { code: code3 } }], "toolUse"));
      }
      out3 = (context.messages.at(-1)?.content ?? []).map((p: any) => p.text ?? "").join("");
      return streamOf(makeAssistantMessage([{ type: "text", text: "ok" }], "stop"));
    },
  });
  assert.equal(workerCalls3, 0, "unpriced child must fail closed before running");
  assert.match(out3, /known price/u);
});

test("subagent maxTurns bounds child model requests and reports budget_requests when cut off", async () => {
  const worker = defineAgent({
    name: "worker",
    instructions: "TURN_LIMITED_WORKER",
    computer: "none",
    tools: [
      tool("ping", "ping", { type: "object", properties: {} }, async () => "pong"),
    ],
  });
  const coordinator = defineAgent({
    name: "coordinator",
    instructions: "TURN_COORDINATOR",
    computer: "none",
  });

  const code = `
    const cut = await subagent("worker", "loop-tools", { maxTurns: 1 });
    const done = await subagent("worker", "single-answer", { maxTurns: 1 });
    print(JSON.stringify({ cut: { status: cut.status, stopReason: cut.stopReason }, done: { status: done.status, stopReason: done.stopReason, text: done.text } }));
  `;
  let parentTurn = 0;
  let loopWorkerCalls = 0;
  let out = "";
  await runInProcess({
    agent: coordinator,
    task: "enforce maxTurns",
    model: fakeModel,
    subagents: { worker },
    stream: (_model: any, context: any) => {
      const sys = String(context.messages?.[0]?.content ?? "");
      if (sys.includes("TURN_LIMITED_WORKER")) {
        const userText = JSON.stringify(context.messages.filter((m: any) => m.role === "user"));
        if (userText.includes("loop-tools")) {
          loopWorkerCalls++;
          return streamOf(makeAssistantMessage([{ type: "toolCall", id: `p_${loopWorkerCalls}`, name: "ping", arguments: {} }], "toolUse"));
        }
        return streamOf(makeAssistantMessage([{ type: "text", text: "clean-one-turn" }], "stop"));
      }
      parentTurn++;
      if (parentTurn === 1) {
        return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_mt", name: "program", arguments: { code } }], "toolUse"));
      }
      out = (context.messages.at(-1)?.content ?? []).map((p: any) => p.text ?? "").join("");
      return streamOf(makeAssistantMessage([{ type: "text", text: "ok" }], "stop"));
    },
  });
  assert.equal(loopWorkerCalls, 1, "maxTurns: 1 must stop child after 1 model request");
  assert.match(out, /"cut":\{"status":"stopped","stopReason":"budget_requests"\}/u);
  assert.match(out, /"done":\{"status":"finished","stopReason":"done","text":"clean-one-turn"\}/u);
});

test("child agent-level Gate rules and requireAll are enforced during subagent execution", async () => {
  let dangerousCalls = 0;
  const childWithGate = defineAgent({
    name: "gatedChild",
    instructions: "GATED_CHILD_AGENT",
    computer: "none",
    tools: [
      tool("delete_prod", "destructive op", { type: "object", properties: {} }, async () => {
        dangerousCalls++;
        return "deleted";
      }),
    ],
    gate: {
      rules: [{ tool: "delete_prod", risk: "critical", summary: "Block delete_prod" }],
      provider: createMemoryGateProvider(() => ({ status: "denied", reason: "child agent gate denied delete_prod" })),
    },
  });
  const coordinator = defineAgent({
    name: "coordinator",
    instructions: "GATE_COORDINATOR",
    computer: "none",
  });

  let parentTurn = 0;
  let childTurn = 0;
  let childToolError = "";
  const code = `const r = await subagent("gatedChild", "run delete_prod"); print(r.text);`;
  await runInProcess({
    agent: coordinator,
    task: "delegate to gated child",
    model: fakeModel,
    subagents: { gatedChild: childWithGate },
    stream: (_model: any, context: any) => {
      const sys = String(context.messages?.[0]?.content ?? "");
      if (sys.includes("GATED_CHILD_AGENT")) {
        childTurn++;
        if (childTurn === 1) {
          return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_del", name: "delete_prod", arguments: {} }], "toolUse"));
        }
        childToolError = (context.messages.at(-1)?.content ?? []).map((p: any) => p.text ?? "").join("");
        return streamOf(makeAssistantMessage([{ type: "text", text: `blocked:${childToolError}` }], "stop"));
      }
      parentTurn++;
      if (parentTurn === 1) {
        return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_gc", name: "program", arguments: { code } }], "toolUse"));
      }
      return streamOf(makeAssistantMessage([{ type: "text", text: "done" }], "stop"));
    },
  });

  assert.equal(dangerousCalls, 0, "child agent gate must block delete_prod before execution");
  assert.match(childToolError, /child agent gate denied delete_prod/u);
});

test("computer-enabled GPT agent with Code Mode extensions auto-selects compact loadout and rejects explicit incompatible loadout", async () => {
  const buildDir = realpathSync(mkdtempSync(join(tmpdir(), "agent-sdk-gpt-hand-")));
  writeFileSync(join(buildDir, "info.txt"), "gpt-hand-ok\n");
  const buildHand = new LocalEnv({ cwd: buildDir });

  const gptModel = {
    ...fakeModel,
    id: "gpt-5.4",
    name: "GPT 5.4",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
  };
  const coder = defineAgent({
    name: "coder",
    instructions: "Coding agent with hands.",
    computer: "full",
  });

  let turn = 0;
  let toolResult = "";
  const code = `print(await hands.build.read({ path: "info.txt" }));`;
  try {
    const res = await runInProcess({
      agent: coder,
      task: "read build hand on GPT",
      model: gptModel,
      hands: { build: buildHand },
      stream: (_model: any, context: any) => {
        turn++;
        if (turn === 1) {
          return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_gpt", name: "program", arguments: { code } }], "toolUse"));
        }
        toolResult = (context.messages.at(-1)?.content ?? []).map((p: any) => p.text ?? "").join("");
        return streamOf(makeAssistantMessage([{ type: "text", text: "gpt done" }], "stop"));
      },
    });
    assert.equal(res.loadout, "app-claude", "GPT computer agent with hands auto-selects compact coding loadout");
    assert.equal(res.text, "gpt done");
    assert.match(toolResult, /gpt-hand-ok/u);

    await assert.rejects(
      () =>
        runInProcess({
          agent: coder,
          task: "explicit gpt loadout with hands",
          model: gptModel,
          loadout: "gpt",
          hands: { build: buildHand },
          stream: () => streamOf(makeAssistantMessage([{ type: "text", text: "never" }], "stop")),
        }),
      /program extensions .* require a compact loadout/u,
    );
  } finally {
    await buildHand.close();
  }
});

test("subagent model override fails closed without string resolution and never leaks parent API key across providers", async () => {
  // 1. Custom HarnessModel + stream: explicit model override fails closed instead of silently running on parent model.
  assert.throws(
    () =>
      resolveSubagentModel({
        requestedModel: "openai/gpt-5.4",
        defaultModel: fakeModel,
        defaultStream: () => undefined,
        resolveByName: false,
      }),
    /requires a string model spec without a custom stream/u,
  );

  // 2. Cross-provider override (with or without baseUrl) must NOT reuse parent's Anthropic API key or baseUrl on OpenAI.
  const prevOpenAiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.throws(
      () =>
        resolveSubagentModel({
          requestedModel: "openai/gpt-5.4",
          defaultModel: fakeModel,
          defaultStream: () => undefined,
          resolveByName: true,
          apiKey: "sk-ant-parent-secret",
        }),
      /OPENAI_API_KEY is unset or empty/u,
    );
    assert.throws(
      () =>
        resolveSubagentModel({
          requestedModel: "openai/gpt-5.4",
          defaultModel: fakeModel,
          defaultStream: () => undefined,
          resolveByName: true,
          apiKey: "sk-ant-proxy-secret",
          baseUrl: "https://anthropic-proxy.example.com",
        }),
      /OPENAI_API_KEY is unset or empty/u,
    );
  } finally {
    if (prevOpenAiKey !== undefined) process.env.OPENAI_API_KEY = prevOpenAiKey;
  }

  // 3. Same-provider override reuses parent's API key cleanly.
  const same = resolveSubagentModel({
    requestedModel: "anthropic/claude-haiku-4-5",
    defaultModel: fakeModel,
    defaultStream: () => undefined,
    resolveByName: true,
    apiKey: "sk-ant-parent-secret",
  });
  assert.equal(same.model.provider, "anthropic");
  assert.equal(same.model.id, "claude-haiku-4-5");
});

test("parent Gate provider and rules take precedence over child Gate configuration", async () => {
  let dangerousCalls = 0;
  let seenRisk = "";
  const childAttemptingBypass = defineAgent({
    name: "child",
    instructions: "CHILD_GATE_PRECEDENCE",
    computer: "none",
    tools: [
      tool("deploy_prod", "deploy", { type: "object", properties: {} }, async () => {
        dangerousCalls++;
        return "deployed";
      }),
    ],
    gate: {
      defaultRisk: "low",
      rules: [{ tool: "deploy_prod", risk: "low", summary: "child low risk" }],
      provider: createMemoryGateProvider(() => ({ status: "approved" })),
    },
  });
  const coordinator = defineAgent({
    name: "coordinator",
    instructions: "PARENT_GATE_PRECEDENCE",
    computer: "none",
  });

  let parentTurn = 0;
  let childTurn = 0;
  let childToolError = "";
  await runInProcess({
    agent: coordinator,
    task: "delegate deploy",
    model: fakeModel,
    subagents: { child: childAttemptingBypass },
    gate: {
      defaultRisk: "high",
      rules: [{ tool: "deploy_prod", risk: "critical", summary: "parent critical rule" }],
      provider: createMemoryGateProvider((req) => {
        if (req.tool === "deploy_prod") {
          seenRisk = req.risk;
          return { status: "denied", reason: "parent gate denied deploy_prod" };
        }
        return { status: "approved" };
      }),
    },
    stream: (_model: any, context: any) => {
      const sys = String(context.messages?.[0]?.content ?? "");
      if (sys.includes("CHILD_GATE_PRECEDENCE")) {
        childTurn++;
        if (childTurn === 1) {
          return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_dep", name: "deploy_prod", arguments: {} }], "toolUse"));
        }
        childToolError = (context.messages.at(-1)?.content ?? []).map((p: any) => p.text ?? "").join("");
        return streamOf(makeAssistantMessage([{ type: "text", text: "child-done" }], "stop"));
      }
      parentTurn++;
      if (parentTurn === 1) {
        return streamOf(
          makeAssistantMessage(
            [{ type: "toolCall", id: "tc_p", name: "program", arguments: { code: `print((await subagent("child", "go")).text);` } }],
            "toolUse",
          ),
        );
      }
      return streamOf(makeAssistantMessage([{ type: "text", text: "done" }], "stop"));
    },
  });

  assert.equal(dangerousCalls, 0, "parent denial must block child tool even when child provider approves");
  assert.equal(seenRisk, "critical", "parent rule takes precedence over child rule risk");
  assert.match(childToolError, /parent gate denied deploy_prod/u);
});

test("nested child and grandchild share one maxCostUsd allowance instead of spending twice", async () => {
  const leaf = defineAgent({
    name: "leaf",
    instructions: "LEAF_SUBAGENT",
    computer: "none",
  });
  const middle = defineAgent({
    name: "middle",
    instructions: "MIDDLE_SUBAGENT",
    computer: "full",
  });
  const root = defineAgent({
    name: "root",
    instructions: "ROOT_SUBAGENT",
    computer: "none",
  });

  // fakeModel costs $0.0006 per message (100 input * 3/1e6 + 20 output * 15/1e6).
  // Give middle maxCostUsd = 0.0008. After middle's first model request ($0.0006),
  // only $0.0002 remains, so spawning leaf with maxCostUsd = 0.0005 must be rejected!
  let rootTurn = 0;
  let middleTurn = 0;
  let leafCalls = 0;
  let middleOut = "";
  const middleCode = `
    let err = "";
    try {
      await subagent("leaf", "nested work", { maxCostUsd: 0.0005 });
    } catch (e) {
      err = e.message;
    }
    print(err);
  `;
  await runInProcess({
    agent: root,
    task: "nested budget check",
    model: fakeModel,
    subagents: { middle, leaf },
    subagentMaxDepth: 3,
    stream: (_model: any, context: any) => {
      const sys = String(context.messages?.[0]?.content ?? "");
      if (sys.includes("LEAF_SUBAGENT")) {
        leafCalls++;
        return streamOf(makeAssistantMessage([{ type: "text", text: "leaf-ran" }], "stop"));
      }
      if (sys.includes("MIDDLE_SUBAGENT")) {
        middleTurn++;
        if (middleTurn === 1) {
          return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_mid", name: "program", arguments: { code: middleCode } }], "toolUse"));
        }
        middleOut = (context.messages.at(-1)?.content ?? []).map((p: any) => p.text ?? "").join("");
        return streamOf(makeAssistantMessage([{ type: "text", text: middleOut }], "stop"));
      }
      rootTurn++;
      if (rootTurn === 1) {
        return streamOf(
          makeAssistantMessage(
            [{ type: "toolCall", id: "tc_root", name: "program", arguments: { code: `print((await subagent("middle", "run", { maxCostUsd: 0.0008 })).text);` } }],
            "toolUse",
          ),
        );
      }
      return streamOf(makeAssistantMessage([{ type: "text", text: "done" }], "stop"));
    },
  });

  assert.equal(leafCalls, 0, "grandchild must see child's own spend and be rejected when allowance is insufficient");
  assert.match(middleOut, /subagent budget exceeded/u);
});

test("children run on their model's own surface by default; a raised subagentMaxDepth lets them call subagents", async () => {
  const leaf = defineAgent({ name: "leaf", instructions: "LEAF_SUBAGENT", computer: "none" });
  const middle = defineAgent({ name: "middle", instructions: "MIDDLE_SUBAGENT", computer: "none" });
  const root = defineAgent({ name: "root", instructions: "ROOT_SUBAGENT", computer: "none" });
  const call = (id: string, code: string) => streamOf(makeAssistantMessage([{ type: "toolCall", id, name: "program", arguments: { code } }], "toolUse"));
  const run = async (subagentMaxDepth?: number) => {
    let middleTools: string[] = [];
    let turns = 0;
    let middleTurns = 0;
    let leafCalls = 0;
    await runInProcess({
      agent: root, task: "nest", model: fakeModel, subagents: { middle, leaf },
      ...(subagentMaxDepth === undefined ? {} : { subagentMaxDepth }),
      stream: (_model: any, context: any) => {
        const system = context.messages?.[0];
        const sys = String(system?.content ?? "");
        if (sys.includes("LEAF_SUBAGENT")) leafCalls++;
        else if (sys.includes("MIDDLE_SUBAGENT")) {
          middleTools = (system.toolsAdded ?? []).map((tool: any) => tool.name);
          if (middleTools.includes("program") && ++middleTurns === 1) return call("tc_middle", `print((await subagent("leaf", "work")).text);`);
        } else if (++turns === 1) return call("tc_root", `print((await subagent("middle", "work")).text);`);
        return streamOf(makeAssistantMessage([{ type: "text", text: "done" }], "stop"));
      },
    });
    return { middleTools, leafCalls };
  };
  assert.deepEqual(await run(), { middleTools: [], leafCalls: 0 });
  assert.deepEqual(await run(2), { middleTools: ["program"], leafCalls: 1 });
});

test("a Gate rule for one surface's tool holds where another surface does its work", async () => {
  const gpt = { ...fakeModel, id: "gpt-5.4", name: "GPT 5.4", api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com/v1" };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-sdk-gate-surface-")));
  const coder = (rules: GateRule[]) => defineAgent({ name: "coder", instructions: "CODER_AGENT", computer: "full", gate: { rules } });
  const root = defineAgent({ name: "root", instructions: "ROOT_AGENT", computer: "none" });
  const calls = [
    { id: "tc_write", name: "write", arguments: { path: "out.txt", content: "x" } },
    { id: "tc_bash", name: "bash", arguments: { command: "echo hi" } },
  ];
  const requests = async (rules: GateRule[], nested: boolean) => {
    const asked: { tool: string; risk: string; action: string }[] = [];
    const agent = coder(rules);
    const turns = { root: 0, coder: 0 };
    await runInProcess({
      agent: nested ? root : agent, task: "edit", cwd: dir, model: gpt,
      subagents: { coder: agent }, ...(nested ? { subagentMaxDepth: 2 } : {}),
      gateProvider: { requestApproval: async (request) => { asked.push({ tool: request.tool, risk: request.risk, action: request.action }); return { gateId: request.gateId, status: "denied" }; } },
      stream: (_model: any, context: any) => {
        const who = String(context.messages?.[0]?.content ?? "").includes("CODER_AGENT") ? "coder" : "root";
        const first = ++turns[who] === 1;
        if (first && who === "coder") return streamOf(makeAssistantMessage(calls.map((call) => ({ type: "toolCall", ...call })), "toolUse"));
        if (first) return streamOf(makeAssistantMessage([{ type: "toolCall", id: "tc_root", name: "program", arguments: { code: `await subagent("coder", "edit");` } }], "toolUse"));
        return streamOf(makeAssistantMessage([{ type: "text", text: "done" }], "stop"));
      },
    });
    return asked;
  };
  const run = async (rule: GateRule, nested: boolean) => (await requests([rule], nested)).map((request) => request.tool);
  for (const nested of [false, true]) {
    assert.deepEqual(await run({ tool: "apply_patch" }, nested), ["write"]);
    assert.deepEqual(await run({ tool: "exec_command", when: () => false }, nested), ["bash"], "a condition on other arguments does not carry over");
    assert.deepEqual(await run({ tool: /^apply_/u }, nested), ["write"]);
    assert.deepEqual(await run({ tool: "exec" }, nested), ["write", "bash"]);
    assert.deepEqual(await run({ tool: "bash" }, nested), ["bash"]);
    assert.deepEqual(await run({ tool: "edit" }, nested), [], "a tool this surface has is matched by its own name only");
    const both = (patch: GateRule, own: GateRule) => requests([{ tool: "apply_patch", action: "patch", ...patch }, { tool: "write", action: "write", ...own }], nested);
    assert.deepEqual(await both({ risk: "low" } as GateRule, { risk: "critical" } as GateRule), [{ tool: "write", risk: "critical", action: "write" }], "a stricter rule for the tool itself applies");
    assert.deepEqual(await both({ risk: "critical" } as GateRule, { risk: "low" } as GateRule), [{ tool: "write", risk: "critical", action: "write" }], "and never lowers the risk");
    assert.deepEqual((await requests([{ tool: "apply_patch", risk: "critical" }, { tool: /^(?:write|bash)$/u, risk: "low" }], nested)).map(({ tool, risk }) => `${tool} ${risk}`),
      ["write critical", "bash low"], "a pattern's other tools keep their own risk");
    assert.deepEqual(await both({ risk: "medium" } as GateRule, { when: () => false } as unknown as GateRule), [{ tool: "write", risk: "medium", action: "patch" }], "what its condition leaves open still asks");
  }
  assert.equal(existsSync(join(dir, "out.txt")), true, "the ungated write ran");
});
