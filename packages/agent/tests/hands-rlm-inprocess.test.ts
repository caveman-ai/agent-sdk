import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineAgent,
  LocalEnv,
  runInProcess,
} from "../src/index.ts";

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
