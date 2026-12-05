/**
 * Verifies live streaming bash output (`tool_execution_update`), first-class planning/question/subagent tools,
 * and per-turn system/developer context + Plan Mode injection on HarnessSession.
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FauxResponseStep, TranscriptContext } from "@earendil-works/pi-ai";
import { appLoadouts } from "../src/app-loadouts.ts";
import { LocalEnv } from "../src/env/local.ts";
import { fauxStep, resolveModel } from "../src/models.ts";
import { HarnessSession, type SessionEvent } from "../src/session.ts";

const root = () => realpathSync(mkdtempSync(join(tmpdir(), "harness-cap-")));

function makeSession(steps: FauxResponseStep[], options: Partial<ConstructorParameters<typeof HarnessSession>[0]> = {}) {
  const resolved = resolveModel("faux/scripted", {}, steps);
  const env = new LocalEnv({ cwd: root() });
  return new HarnessSession({
    model: resolved.model,
    stream: (model, context, streamOptions) => resolved.models.streamSimple(model, context, { ...streamOptions, apiKey: "faux" }),
    effort: "high",
    loadout: appLoadouts().claude,
    env,
    ...options,
  });
}

const userTexts = (context: TranscriptContext) =>
  context.messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")));

test("bash streams live output deltas via tool_execution_update before completion", async () => {
  const updates: string[] = [];
  const s = makeSession([
    () => fauxStep({ toolCalls: [{ name: "bash", arguments: { command: "echo line-one; sleep 0.08; echo line-two" } }] }),
    () => fauxStep({ text: "done" }),
  ]);
  try {
    const out = await s.runTurn("run streamed command", {
      onEvent: (ev: SessionEvent) => {
        if (ev.type === "pi" && ev.event.type === "tool_execution_update") {
          const details = (ev.event.partialResult as { details?: { delta?: string; streaming?: boolean } } | undefined)?.details;
          if (details?.streaming && typeof details.delta === "string") {
            updates.push(details.delta);
          }
        }
      },
    });
    assert.equal(out.status, "finished");
    assert.ok(updates.length >= 1, `expected live tool_execution_update deltas, got ${updates.length}`);
    const combined = updates.join("");
    assert.match(combined, /line-one/u);
    assert.match(combined, /line-two/u);
  } finally {
    await s.close();
  }
});

test("planning hooks expose update_plan, propose_plan, ask_user_question, and delegate_subagent", async () => {
  const events: SessionEvent[] = [];
  const seenSubagent: string[] = [];
  const s = makeSession(
    [
      () => fauxStep({
        toolCalls: [
          {
            name: "update_plan",
            arguments: {
              explanation: "Initial breakdown",
              plan: [
                { step: "Inspect architecture", status: "in_progress" },
                { step: "Write plan", status: "pending" },
              ],
            },
          },
          {
            name: "ask_user_question",
            arguments: {
              questions: [
                {
                  id: "q1",
                  header: "Cache",
                  question: "Which cache backend?",
                  options: [{ label: "Redis" }, { label: "In-memory" }],
                },
              ],
            },
          },
          {
            name: "delegate_subagent",
            arguments: { title: "Audit files", prompt: "List modules", readonly: true },
          },
          {
            name: "propose_plan",
            arguments: { title: "Cache plan", plan_markdown: "## Plan\n1. Use Redis" },
          },
        ],
      }),
      () => fauxStep({ text: "Plan ready for review." }),
    ],
    {
      planning: {
        onPlanUpdated: () => {},
        onPlanProposed: () => {},
        askUserQuestion: async (questions) =>
          questions.map((q) => ({ questionId: q.id, selectedOptions: [q.options[0]!.label] })),
        runSubagent: async (req) => {
          seenSubagent.push(req.title);
          return { subagentThreadId: "sub-1", status: "completed", summary: "Found 3 modules." };
        },
      },
    },
  );
  try {
    assert.ok(s.toolNames.includes("update_plan"));
    assert.ok(s.toolNames.includes("propose_plan"));
    assert.ok(s.toolNames.includes("ask_user_question"));
    assert.ok(s.toolNames.includes("delegate_subagent"));
    const out = await s.runTurn("design cache layer", {
      interactionMode: "plan",
      onEvent: (ev) => events.push(ev),
    });
    assert.equal(out.status, "finished");
    assert.deepEqual(seenSubagent, ["Audit files"]);
    const planUpdated = events.find((e) => e.type === "plan_updated");
    const planProposed = events.find((e) => e.type === "plan_proposed");
    assert.ok(planUpdated && planUpdated.type === "plan_updated");
    assert.equal(planUpdated.plan.length, 2);
    assert.ok(planProposed && planProposed.type === "plan_proposed");
    assert.equal(planProposed.title, "Cache plan");
    assert.match(planProposed.planMarkdown, /Use Redis/u);
  } finally {
    await s.close();
  }
});

test("turnContext injects systemContext, developerContext, and Plan Mode cleanly per turn", async () => {
  const seen: string[][] = [];
  const s = makeSession([
    (ctx) => {
      seen.push(userTexts(ctx));
      return fauxStep({ text: "ok" });
    },
  ]);
  try {
    const out = await s.runTurn("analyze repo", {
      systemContext: "Repo uses pnpm workspaces.",
      developerContext: "Never run destructive git commands.",
      interactionMode: "plan",
    });
    assert.equal(out.status, "finished");
    const firstUser = seen[0]?.[0] ?? "";
    assert.match(firstUser, /<system_context>\nRepo uses pnpm workspaces\.\n<\/system_context>/u);
    assert.match(firstUser, /<developer_context>\nNever run destructive git commands\.\n<\/developer_context>/u);
    assert.match(firstUser, /<interaction_mode name="plan">/u);
    assert.match(firstUser, /analyze repo/u);
  } finally {
    await s.close();
  }
});
