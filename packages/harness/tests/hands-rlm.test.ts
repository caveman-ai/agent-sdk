/**
 * End-to-end proofs for multi-target `hands`, RLM Code Mode (`ask` + `subagent`),
 * and configurable `compaction` (`estimator: "dense"`, `keepRecentTurns`) inside
 * `HarnessSession` running real QuickJS-WASM programs.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FauxResponseStep, TranscriptContext } from "@earendil-works/pi-ai";
import { appLoadouts } from "../src/app-loadouts.ts";
import { LocalEnv } from "../src/env/local.ts";
import { createMemoryGateProvider } from "../src/gate.ts";
import { normalizeLoadout } from "../src/loadout.ts";
import { fauxStep, resolveModel } from "../src/models.ts";
import { runHarness } from "../src/run.ts";
import {
  HarnessSession,
  isCompactionSummary,
  type SessionEvent,
} from "../src/session.ts";
import type { ProgramAskOptions, ProgramSubagentOptions } from "../src/tools/program.ts";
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
  const denseSample = "id_9918273645={a:123456,b:789012,c:345678}\n".repeat(80);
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
  // The room is 1,500 tokens: turn 1 stays under it, turn 1 + turn 2 crosses it in-loop, and the summary, the env block
  // and turn 2 fit in half of it.
  const tightModel = { ...resolved.model, contextWindow: 3200, maxTokens: 100 };
  const s = new HarnessSession({
    model: tightModel,
    stream: (model, context, streamOptions) =>
      resolved.models.streamSimple(model, context, { ...streamOptions, apiKey: "faux" }),
    effort: "high",
    loadout: appLoadouts().general,
    env: new LocalEnv({ cwd: makeTempDir("harness-compact-tail-") }),
    compaction: {
      triggerShare: 0.5, // limit = 1600, reserve = 100 -> triggers when size >= 1500
      keepRecentTurns: 1,
      estimator: "dense",
    },
  });

  const userTextsOf = (ctx: TranscriptContext) =>
    ctx.messages
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join("")));

  try {
    await s.runTurn(`turn-1-early ${denseSample.slice(0, 2600)}`, { onEvent: (ev) => events.push(ev) });
    assert.equal(events.some((ev) => ev.type === "compacted"), false, "turn 1 alone stays below threshold");
    const turn2 = await s.runTurn(`turn-2-keep-me ${denseSample.slice(0, 600)}`, { onEvent: (ev) => events.push(ev) });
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

test("turn cancellation aborts running named-hand shell commands and prevents queued hand commands from starting", async () => {
  const buildDir = makeTempDir("harness-hand-cancel-");
  const buildHand = new LocalEnv({ cwd: buildDir });
  const markerPath = join(buildDir, "should-not-exist.txt");
  const queuedMarkerPath = join(buildDir, "queued-should-not-exist.txt");
  const controller = new AbortController();

  const code = `
    await Promise.all([
      hands.build.bash({ command: "sleep 10 && echo ran > ${markerPath}" }),
      hands.build.bash({ command: "sleep 10 && echo queued > ${queuedMarkerPath}" }),
    ]);
  `;

  const s = makeSession(
    [
      () => fauxStep({ toolCalls: [{ name: "program", arguments: { code }, id: "call_cancel_1" }] }),
      () => fauxStep({ text: "unreachable" }),
    ],
    { hands: { build: buildHand } },
  );

  try {
    const started = performance.now();
    const timer = setTimeout(() => controller.abort(new Error("user cancelled")), 150);
    const outcome = await s.runTurn("start build", { signal: controller.signal });
    clearTimeout(timer);
    const elapsedMs = performance.now() - started;

    assert.equal(outcome.status, "stopped");
    assert.equal(outcome.stopReason, "aborted");
    assert.ok(elapsedMs < 3000, `expected prompt abort, took ${elapsedMs.toFixed(0)}ms`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(existsSync(markerPath), false, "aborted hand command must not finish or write files");
    assert.equal(existsSync(queuedMarkerPath), false, "queued hand command must not run after abort");
  } finally {
    await s.close();
    await buildHand.close();
  }
});

test("programAsk side calls pass through Caveman Gate and nested hooks", async () => {
  let askInvocations = 0;
  let deniedToolResult = "";
  const events: SessionEvent[] = [];

  const code = `
    let blocked = "";
    try {
      await ask("secret prompt", { json: false });
    } catch (err) {
      blocked = err.message;
    }
    print(blocked);
  `;

  const deniedSession = makeSession(
    [
      () => fauxStep({ toolCalls: [{ name: "program", arguments: { code }, id: "call_ask_gate_1" }] }),
      (context) => {
        const last = context.messages.at(-1) as { content: { type: string; text?: string }[] };
        deniedToolResult = last.content.map((p) => p.text ?? "").join("");
        return fauxStep({ text: "done" });
      },
    ],
    {
      programAsk: async () => {
        askInvocations++;
        return "should-not-run";
      },
      gate: {
        requireAll: true,
        provider: createMemoryGateProvider((req) =>
          req.tool === "ask"
            ? { status: "denied", reason: "ask calls require explicit approval" }
            : { status: "approved" },
        ),
      },
    },
  );

  try {
    const outcome = await deniedSession.runTurn("try ask under gate", { onEvent: (ev) => events.push(ev) });
    assert.equal(outcome.status, "finished");
    assert.equal(askInvocations, 0, "denied ask() must never invoke programAsk");
    assert.match(deniedToolResult, /ask calls require explicit approval/u);
    assert.ok(
      events.some((ev) => ev.type === "gate_decided" && ev.request.tool === "ask" && ev.decision.status === "denied"),
      "gate_decided recorded for ask",
    );
  } finally {
    await deniedSession.close();
  }

  let approvedResult = "";
  const approvedEvents: SessionEvent[] = [];
  const approvedSession = makeSession(
    [
      () => fauxStep({ toolCalls: [{ name: "program", arguments: { code: `print(await ask("ok?"));` }, id: "call_ask_gate_2" }] }),
      (context) => {
        const last = context.messages.at(-1) as { content: { type: string; text?: string }[] };
        approvedResult = last.content.map((p) => p.text ?? "").join("");
        return fauxStep({ text: "done" });
      },
    ],
    {
      programAsk: async () => "approved-answer",
      gate: {
        requireAll: true,
        provider: createMemoryGateProvider(() => ({ status: "approved" })),
      },
    },
  );

  try {
    const outcome = await approvedSession.runTurn("approve ask", { onEvent: (ev) => approvedEvents.push(ev) });
    assert.equal(outcome.status, "finished");
    assert.match(approvedResult, /approved-answer/u);
    assert.ok(approvedEvents.some((ev) => ev.type === "nested_start" && ev.call.name === "ask"));
    assert.ok(approvedEvents.some((ev) => ev.type === "nested_end" && ev.call.name === "ask" && !ev.isError));
  } finally {
    await approvedSession.close();
  }
});

test("exec and non-program loadouts fail closed when program extensions are configured", () => {
  const handDir = makeTempDir("harness-gpt-hand-");
  const hand = new LocalEnv({ cwd: handDir });
  assert.throws(
    () => makeSession([], { loadout: appLoadouts().gpt, hands: { build: hand } }),
    /program extensions .* require a compact loadout/u,
  );
  assert.throws(
    () => makeSession([], { loadout: appLoadouts().gpt, subagent: async () => ({ text: "", status: "finished" }) }),
    /program extensions .* require a compact loadout/u,
  );
  assert.throws(
    () => makeSession([], { loadout: appLoadouts().general, programAsk: async () => "ok" }),
    /program extensions .* require a compact loadout/u,
  );
  void hand.close();
});

test("compaction shrinks oversized active turns instead of leaving oversized tool results intact", async () => {
  const seenAfterCompaction: TranscriptContext[] = [];
  const events: SessionEvent[] = [];
  const hugeOutput = "BIG_TOOL_RESULT_".repeat(160); // ~2560 chars -> ~1200 dense tokens, well over 450 limit
  const resolved = resolveModel("faux/oversized-turn", {}, [
    // Turn 1: short reply
    () => fauxStep({ text: "turn-1-ok" }),
    // Turn 2 step 1: emits a tool call whose result alone exceeds the context window
    () => fauxStep({ toolCalls: [{ name: "dump", arguments: {}, id: "tc_big_1" }] }),
    // In-loop compaction summary call (oversized Turn 2 must be summarized too)
    (context) => {
      seenAfterCompaction.push(context);
      return fauxStep({ text: "SUMMARY_INCLUDING_BIG_TOOL_RESULT" });
    },
    // Turn 2 step 2: receives compacted context without the raw oversized tool result
    (context) => {
      seenAfterCompaction.push(context);
      return fauxStep({ text: "turn-2-finished" });
    },
  ]);
  const tightModel = { ...resolved.model, contextWindow: 1000, maxTokens: 100 };
  const s = new HarnessSession({
    model: tightModel,
    stream: (model, context, streamOptions) =>
      resolved.models.streamSimple(model, context, { ...streamOptions, apiKey: "faux" }),
    effort: "high",
    loadout: appLoadouts().general,
    env: new LocalEnv({ cwd: makeTempDir("harness-compact-oversized-") }),
    tools: [
      {
        name: "dump",
        label: "dump",
        description: "Return a huge payload",
        parameters: { type: "object", properties: {} } as any,
        execute: async () => ({ content: [{ type: "text" as const, text: hugeOutput }], details: {} }),
      },
    ],
    compaction: {
      triggerShare: 0.45, // limit = 450, reserve = 100 -> target = 350
      keepRecentTurns: 1,
      estimator: "dense",
    },
  });

  try {
    await s.runTurn("short turn 1", { onEvent: (ev) => events.push(ev) });
    const t2 = await s.runTurn("run dump tool", { onEvent: (ev) => events.push(ev) });
    assert.equal(t2.status, "finished", JSON.stringify(t2));
    assert.equal(t2.finalText, "turn-2-finished");
    assert.equal(events.filter((ev) => ev.type === "compacted").length, 1);

    assert.equal(seenAfterCompaction.length, 2);
    const nextRequest = seenAfterCompaction[1]!;
    const serialized = JSON.stringify(nextRequest.messages);
    assert.match(serialized, /SUMMARY_INCLUDING_BIG_TOOL_RESULT/u);
    assert.doesNotMatch(serialized, /BIG_TOOL_RESULT_BIG_TOOL_RESULT_/u, "oversized tool result was compacted instead of sent verbatim");
    // Verify no orphaned toolResult exists without its toolCall
    const nonSystem = nextRequest.messages.filter((m) => m.role !== "system");
    assert.notEqual(nonSystem[0]?.role, "toolResult");
    assert.equal(nonSystem.filter((m) => m.role === "toolResult").length, 0);
  } finally {
    await s.close();
  }
});

test("subsequent compaction after an earlier summary still preserves the latest turn when user turns <= keepRecentTurns", async () => {
  const chunk = (chars: number) => "id_9918273645={a:123456,b:789012,c:345678}\n".repeat(50).slice(0, chars); // ~1.9 characters a token
  const seenAfterCompactions: TranscriptContext[] = [];
  const events: SessionEvent[] = [];
  const resolved = resolveModel("faux/repeat-compact", {}, [
    // Turn 1
    () => fauxStep({ text: "ans-1" }),
    // Turn 2
    () => fauxStep({ text: "ans-2" }),
    // Compaction #1 in Turn 3: summarizes Turn 1 + Turn 2, preserves Turn 3
    () => fauxStep({ text: "SUMMARY_1" }),
    // Turn 3 reply
    () => fauxStep({ text: `ans-3 ${chunk(2200)}` }),
    // Compaction #2 in Turn 4 when non-summary user turns (2) <= keepRecentTurns (2):
    // must fold [SUMMARY_1, turn-3] into SUMMARY_2 while preserving turn-4 verbatim!
    () => fauxStep({ text: "SUMMARY_2" }),
    // Turn 4 reply
    (context) => {
      seenAfterCompactions.push(context);
      return fauxStep({ text: "ans-4" });
    },
  ]);

  const tightModel = { ...resolved.model, contextWindow: 2200, maxTokens: 100 };
  const s = new HarnessSession({
    model: tightModel,
    stream: (model, context, streamOptions) =>
      resolved.models.streamSimple(model, context, { ...streamOptions, apiKey: "faux" }),
    effort: "high",
    loadout: { ...appLoadouts().general, context: { env: "off" } }, // the limit is a few hundred tokens: no env block in it
    env: new LocalEnv({ cwd: makeTempDir("harness-compact-repeat-") }),
    compaction: {
      triggerShare: 0.5, // limit = 1100, reserve = 100 -> room 1000, of which a kept tail fills at most half
      keepRecentTurns: 2,
      estimator: "dense",
    },
  });

  const userTextsOf = (ctx: TranscriptContext) =>
    ctx.messages
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join("")));

  try {
    await s.runTurn(`turn-1 ${chunk(900)}`, { onEvent: (ev) => events.push(ev) });
    await s.runTurn(`turn-2 ${chunk(900)}`, { onEvent: (ev) => events.push(ev) });
    await s.runTurn(`turn-3 ${chunk(620)}`, { onEvent: (ev) => events.push(ev) });
    const t4 = await s.runTurn(`turn-4-keep ${chunk(450)}`, { onEvent: (ev) => events.push(ev) });
    assert.equal(t4.status, "finished", JSON.stringify(t4));
    assert.equal(t4.finalText, "ans-4");
    assert.equal(events.filter((ev) => ev.type === "compacted").length, 2, "compaction ran twice");
    assert.equal(seenAfterCompactions.length, 1);

    const turn4Users = userTextsOf(seenAfterCompactions[0]!);
    assert.ok(isCompactionSummary(turn4Users[0]!), "starts with second summary");
    assert.match(turn4Users[0]!, /SUMMARY_2/u);
    assert.ok(
      turn4Users.some((t) => t.includes("turn-4-keep")),
      `expected latest turn preserved verbatim after second compaction, got: ${JSON.stringify(turn4Users)}`,
    );
  } finally {
    await s.close();
  }
});

test("built-in runHarness ask() enforces maxCostUsd and resolves per-call model overrides", async () => {
  const dir = makeTempDir("harness-ask-cost-");
  const env = new LocalEnv({ cwd: dir });
  const loadout = normalizeLoadout({
    name: "test-ask-cost",
    surface: "compact",
    prompt: { sections: ["compact.tools"] },
    tools: {
      program: { exposure: "eager", limits: { ask: true } },
    },
    limits: { output_cap_bytes: 51200, output_cap_lines: 2000, spill: true },
    policy: { loop: { nudge_at: 3, stop_at: 6 }, empty_turns_stop: 3, length_continuations: 3, tool_execution: "parallel" },
    wire: { cache_retention: "short", max_retries: 0 },
    context: { env: "user" },
  });

  let capturedToolOut = "";
  const code = `
    let capErr = "";
    try {
      await ask("Explain " + "x".repeat(500), { maxCostUsd: 0.000001 });
    } catch (err) {
      capErr = err.message;
    }
    let badModelErr = "";
    try {
      await ask("hi", { model: "nonexistent/model" });
    } catch (err) {
      badModelErr = err.message;
    }
    const ok = await ask("hi", { model: "faux/alt-ask", maxCostUsd: 0.5 });
    print(JSON.stringify({ capErr, badModelErr, ok }));
  `;

  try {
    const res = await runHarness({
      prompt: "test ask options",
      model: "faux/main-ask",
      effort: "high",
      loadout,
      env,
      fauxSteps: [
        () => fauxStep({ toolCalls: [{ name: "program", arguments: { code }, id: "tc_ask_run_1" }] }),
        (context) => {
          const last = context.messages.at(-1) as { content: { type: string; text?: string }[] };
          capturedToolOut = last.content.map((p) => p.text ?? "").join("");
          return fauxStep({ text: "ask checks done" });
        },
      ],
      askFauxSteps: [
        () => fauxStep({ text: "alt-model-reply" }),
      ],
    });
    assert.equal(res.status, "finished", JSON.stringify(res));
    assert.match(capturedToolOut, /exceeds maxCostUsd|no output token allowance/u, "tight maxCostUsd rejected before sending");
    assert.match(capturedToolOut, /not wired/u, "unknown model override rejected fail-closed");
    assert.match(capturedToolOut, /"ok":"alt-model-reply"/u, "valid model override with sufficient maxCostUsd succeeded");
  } finally {
    await env.close();
  }
});

test("ask() on another provider uses that provider's own key, also when its base URL is overridden", async () => {
  const keys: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    keys.push(request.headers["x-api-key"] as string | undefined);
    request.resume();
    response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "stub" } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "anthropic-key";
  const env = new LocalEnv({ cwd: makeTempDir("harness-ask-key-") });
  const { claude } = appLoadouts();
  try {
    await runHarness({
      prompt: "ask another provider", model: "faux/main-ask", effort: "high", env,
      loadout: normalizeLoadout({
        name: "test-ask-key", surface: "compact", prompt: { sections: ["compact.tools"] },
        tools: { program: { exposure: "eager", limits: { ask: true } } }, policy: { loop: claude.policy.loop }, wire: { max_retries: 0 },
      }),
      modelOptions: { apiKey: "run-key", anthropicBaseUrl: `http://127.0.0.1:${port}` },
      fauxSteps: [
        () => fauxStep({ toolCalls: [{ name: "program", arguments: { code: `await ask("hi", { model: "anthropic/claude-haiku-4-5" }).catch(() => undefined);` } }] }),
        () => fauxStep({ text: "done" }),
      ],
    });
    assert.ok(keys.length > 0, "the call reached the provider's base URL");
    assert.deepEqual([...new Set(keys)], ["anthropic-key"]);
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
    await env.close();
    server.close();
  }
});
