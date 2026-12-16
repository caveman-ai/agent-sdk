/**
 * End-to-end proofs for multi-target `hands`, RLM Code Mode (`ask` + `subagent`),
 * and configurable `compaction` (`estimator: "dense"`, `keepRecentTurns`) inside
 * `HarnessSession` running real QuickJS-WASM programs.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FauxResponseStep, TranscriptContext } from "@earendil-works/pi-ai";
import { appLoadouts } from "../src/app-loadouts.ts";
import { LocalEnv } from "../src/env/local.ts";
import { createMemoryGateProvider } from "../src/gate.ts";
import { fauxStep, resolveModel } from "../src/models.ts";
import {
  HarnessSession,
  isCompactionSummary,
  type ProgramAskOptions,
  type ProgramSubagentOptions,
  type SessionEvent,
} from "../src/session.ts";
import { estimateTokens } from "../src/tools/tokens.ts";

const makeTempDir = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function makeSession(
  steps: FauxResponseStep[],
  options: Partial<ConstructorParameters<typeof HarnessSession>[0]> = {},
) {
  const resolved = resolveModel("faux/scripted", {}, steps);
  const env = options.env ?? new LocalEnv({ cwd: makeTempDir("harness-hands-main-") });
  return new HarnessSession({
    model: resolved.model,
    stream: (model, context, streamOptions) =>
      resolved.models.streamSimple(model, context, { ...streamOptions, apiKey: "faux" }),
    effort: "high",
    loadout: appLoadouts().claude,
    env,
    ...options,
  });
}

test("multi-target hands run in parallel in QuickJS and obey per-hand Caveman Gate rules", async () => {
  const localDir = makeTempDir("harness-hand-local-");
  const buildDir = makeTempDir("harness-hand-build-");
  writeFileSync(join(localDir, "app.txt"), "local-app-state\n");
  writeFileSync(join(buildDir, "version.txt"), "build-v42\n");

  const localHand = new LocalEnv({ cwd: localDir });
  const buildHand = new LocalEnv({ cwd: buildDir });
  const events: SessionEvent[] = [];
  let toolResultText = "";

  const code = `
    const [app, ver] = await Promise.all([
      hands.local.read({ path: "app.txt" }),
      hands.build.bash({ command: "cat version.txt" }),
    ]);
    await hands.local.write({ path: "written.txt", content: app.trim() + ":" + ver.output.trim() });
    let blocked = "";
    try {
      await hands.build.write({ path: "forbidden.txt", content: "nope" });
    } catch (err) {
      blocked = err.message;
    }
    print(JSON.stringify({ app: app.trim(), ver: ver.output.trim(), blocked }));
  `;

  const s = makeSession(
    [
      () => fauxStep({ toolCalls: [{ name: "program", arguments: { code }, id: "call_hands_1" }] }),
      (context) => {
        const last = context.messages.at(-1) as { content: { type: string; text?: string }[] };
        toolResultText = last.content.map((p) => p.text ?? "").join("");
        return fauxStep({ text: "hands completed" });
      },
    ],
    {
      hands: { local: localHand, build: buildHand },
      gate: {
        provider: createMemoryGateProvider((req) =>
          req.tool === "hands.build.write"
            ? { status: "denied", reason: "build hand is read-only for writes" }
            : { status: "approved" },
        ),
        rules: [{ tool: /^hands\.build\.write$/u, risk: "high", summary: "Block writes on build hand" }],
      },
    },
  );

  try {
    assert.ok(s.toolNames.includes("program"), "hands automatically exposes program tool on compact loadouts");
    const outcome = await s.runTurn("inspect local and build hands", {
      onEvent: (ev) => events.push(ev),
    });
    assert.equal(outcome.status, "finished", JSON.stringify(outcome));
    assert.equal(outcome.finalText, "hands completed");
    assert.match(toolResultText, /"app":"local-app-state"/u);
    assert.match(toolResultText, /"ver":"build-v42"/u);
    assert.match(toolResultText, /build hand is read-only for writes/u);
    assert.equal(readFileSync(join(localDir, "written.txt"), "utf8"), "local-app-state:build-v42");
    assert.equal(existsSync(join(buildDir, "forbidden.txt")), false, "gated write never touched build hand");

    const nestedNames = events
      .filter((ev): ev is Extract<SessionEvent, { type: "nested_start" }> => ev.type === "nested_start")
      .map((ev) => ev.call.name);
    assert.ok(nestedNames.includes("hands.local.read"));
    assert.ok(nestedNames.includes("hands.build.bash"));
    assert.ok(nestedNames.includes("hands.local.write"));
    assert.ok(!nestedNames.includes("hands.build.write"), "denied hand call never started");
    assert.ok(events.some((ev) => ev.type === "gate_decided" && ev.request.tool === "hands.build.write" && ev.decision.status === "denied"));
  } finally {
    await s.close();
    await localHand.close();
    await buildHand.close();
  }
});

test("RLM Code Mode maps ask() and subagent() in parallel and returns only reduced output to parent context", async () => {
  const seenAskOpts: ProgramAskOptions[] = [];
  const seenSubagentCalls: Array<{ target: string; task: string; opts: ProgramSubagentOptions }> = [];
  let parentToolResult = "";

  const noisyBlob = "NOISY_RAW_LOG_".repeat(400);
  const code = `
    const noisy = ${JSON.stringify(noisyBlob)};
    const [a1, a2, sub1, sub2] = await Promise.all([
      ask("score chunk 1: " + noisy, { json: true, model: "fast-tier", maxCostUsd: 0.02 }),
      ask("score chunk 2: " + noisy, { json: true, model: "fast-tier", maxCostUsd: 0.02 }),
      subagent("reviewer", "audit auth module", { model: "balanced-tier", maxCostUsd: 0.15, maxTurns: 3, json: true }),
      subagent("reviewer", "audit billing module", { model: "balanced-tier", maxCostUsd: 0.15, maxTurns: 3, json: true }),
    ]);
    const totalScore = a1.score + a2.score;
    const findings = [sub1.json.finding, sub2.json.finding];
    print(JSON.stringify({ totalScore, findings, totalSubCost: sub1.costUsd + sub2.costUsd }));
  `;

  const s = makeSession(
    [
      () => fauxStep({ toolCalls: [{ name: "program", arguments: { code }, id: "call_rlm_1" }] }),
      (context) => {
        const last = context.messages.at(-1) as { content: { type: string; text?: string }[] };
        parentToolResult = last.content.map((p) => p.text ?? "").join("");
        return fauxStep({ text: "reduced ok" });
      },
    ],
    {
      programAsk: async (_prompt, opts) => {
        seenAskOpts.push(opts);
        return JSON.stringify({ score: 5 });
      },
      subagent: async (target, task, opts) => {
        seenSubagentCalls.push({ target, task, opts });
        return {
          sessionId: `sub-${seenSubagentCalls.length}`,
          text: `done:${task}`,
          json: { finding: task.includes("auth") ? "auth-ok" : "billing-ok" },
          status: "finished",
          costUsd: 0.04,
        };
      },
    },
  );

  try {
    assert.ok(s.toolNames.includes("program"));
    const outcome = await s.runTurn("run parallel audit");
    assert.equal(outcome.status, "finished", JSON.stringify(outcome));
    assert.equal(seenAskOpts.length, 2);
    assert.equal(seenAskOpts[0]!.model, "fast-tier");
    assert.equal(seenAskOpts[0]!.maxCostUsd, 0.02);
    assert.equal(seenSubagentCalls.length, 2);
    assert.equal(seenSubagentCalls[0]!.target, "reviewer");
    assert.equal(seenSubagentCalls[0]!.opts.model, "balanced-tier");
    assert.equal(seenSubagentCalls[0]!.opts.maxTurns, 3);
    assert.equal(seenSubagentCalls[0]!.opts.json, true);

    assert.match(parentToolResult, /"totalScore":10/u);
    assert.match(parentToolResult, /"auth-ok","billing-ok"/u);
    assert.doesNotMatch(parentToolResult, /NOISY_RAW_LOG_/u, "raw intermediate payloads stay in the isolate");
  } finally {
    await s.close();
  }
});

test("compaction with estimator='dense' and keepRecentTurns preserves the tail turn verbatim after summary", async () => {
  const denseSample = "id_9918273645={a:123456,b:789012,c:345678}\n".repeat(40);
  const denseCount = estimateTokens(denseSample, "dense");
  const bytes4Count = estimateTokens(denseSample, "bytes4");
  assert.ok(
    denseCount > bytes4Count * 1.3,
    `expected dense (${denseCount}) to significantly exceed bytes4 (${bytes4Count}) on dense code/digit text`,
  );

  const seenContexts: TranscriptContext[] = [];
  const events: SessionEvent[] = [];
  const resolved = resolveModel("faux/compact-tail", {}, [
    // Step 1: Turn 1 reply (under compaction threshold)
    () => fauxStep({ text: "answer-1" }),
    // Step 2: Turn 2 crosses threshold in-loop -> summarizes Turn 1 while keeping Turn 2 verbatim
    (context) => {
      seenContexts.push(context);
      return fauxStep({ text: "COMPACT_SUMMARY_OF_TURN_1" });
    },
    // Step 3: Turn 2 reply sees [summary, turn-2 user]
    (context) => {
      seenContexts.push(context);
      return fauxStep({ text: "answer-2" });
    },
    // Step 4: Turn 3 reply sees [summary, turn-2 user, turn-2 assistant, turn-3 user] (no double compaction)
    (context) => {
      seenContexts.push(context);
      return fauxStep({ text: "answer-3" });
    },
  ]);
  // Use app-general (small prefix): turn 1 (~200 dense tokens) stays under 350,
  // turn 1 + turn 2 (~420 tokens) crosses 350 in-loop, and summary + preserved turn 2 (~240 tokens) stays under 350.
  const tightModel = { ...resolved.model, contextWindow: 1000, maxTokens: 100 };
  const s = new HarnessSession({
    model: tightModel,
    stream: (model, context, streamOptions) =>
      resolved.models.streamSimple(model, context, { ...streamOptions, apiKey: "faux" }),
    effort: "high",
    loadout: appLoadouts().general,
    env: new LocalEnv({ cwd: makeTempDir("harness-compact-tail-") }),
    compaction: {
      triggerShare: 0.45, // limit = 450, reserve = 100 -> triggers when size >= 350
      keepRecentTurns: 1,
      estimator: "dense",
    },
  });

  const userTextsOf = (ctx: TranscriptContext) =>
    ctx.messages
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join("")));

  try {
    await s.runTurn(`turn-1-early ${denseSample.slice(0, 400)}`, { onEvent: (ev) => events.push(ev) });
    assert.equal(events.some((ev) => ev.type === "compacted"), false, "turn 1 alone stays below threshold");
    const turn2 = await s.runTurn(`turn-2-keep-me ${denseSample.slice(0, 400)}`, { onEvent: (ev) => events.push(ev) });
    assert.equal(turn2.status, "finished", JSON.stringify(turn2));
    assert.equal(turn2.finalText, "answer-2");
    const turn3 = await s.runTurn("turn-3-now", { onEvent: (ev) => events.push(ev) });
    assert.equal(turn3.status, "finished", JSON.stringify(turn3));
    assert.equal(turn3.finalText, "answer-3");
    assert.equal(events.filter((ev) => ev.type === "compacted").length, 1, "compaction fired once (no double compaction on preserved tail)");

    assert.equal(seenContexts.length, 3);
    const summaryInputTexts = userTextsOf(seenContexts[0]!);
    assert.ok(summaryInputTexts.some((t) => t.includes("turn-1-early")), "older turn was summarized");
    assert.ok(!summaryInputTexts.some((t) => t.includes("turn-2-keep-me")), "kept tail turn was excluded from summary input");

    const turn2Users = userTextsOf(seenContexts[1]!);
    assert.ok(isCompactionSummary(turn2Users[0]!), "turn 2 starts with compaction summary");
    assert.match(turn2Users[0]!, /COMPACT_SUMMARY_OF_TURN_1/u);
    assert.match(turn2Users[1]!, /turn-2-keep-me/u, "turn 2 user prompt preserved verbatim after summary");

    const turn3Users = userTextsOf(seenContexts[2]!);
    assert.ok(isCompactionSummary(turn3Users[0]!), "turn 3 keeps compaction summary");
    assert.match(turn3Users[1]!, /turn-2-keep-me/u, "turn 2 stays in committed history");
    assert.equal(turn3Users[2], "turn-3-now");
  } finally {
    await s.close();
  }
});

test("invalid hand names fail closed on session construction", () => {
  const dir = makeTempDir("harness-bad-hand-");
  const hand = new LocalEnv({ cwd: dir });
  assert.throws(
    () => makeSession([], { hands: { "bad-name": hand } }),
    /invalid hand name/u,
  );
  const protoObj = Object.defineProperty({}, "__proto__", { value: hand, enumerable: true }) as Record<string, LocalEnv>;
  assert.throws(
    () => makeSession([], { hands: protoObj }),
    /invalid hand name/u,
  );
  assert.throws(
    () => makeSession([], { hands: { constructor: hand } }),
    /invalid hand name/u,
  );
  void hand.close();
});
