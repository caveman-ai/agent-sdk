/**
 * First-class planning, structured user-question, and subagent delegation tools for host-embedded harness sessions.
 *
 * Hosts wire callbacks through `PlanningHooks` (passed on `HarnessSessionOptions.planning`), and the harness exposes
 * the corresponding tools cleanly alongside the active surface so any model can maintain live task lists, propose
 * architectural plans, ask structured multi-choice questions, and delegate focused subagent work.
 */
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { TextContent } from "@earendil-works/pi-ai";
import { Type, type TSchema } from "typebox";
import type { ToolDetails } from "./compact.ts";

export type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanStep {
  step: string;
  status: PlanStepStatus;
}

export interface PlanUpdateInput {
  explanation?: string;
  plan: PlanStep[];
}

export interface ProposedPlanInput {
  title?: string;
  planMarkdown: string;
}

export interface UserQuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestion {
  id: string;
  header: string;
  question: string;
  options: UserQuestionOption[];
  multiSelect?: boolean;
}

export interface UserQuestionAnswer {
  questionId: string;
  selectedOptions?: string[];
  freeText?: string;
}

export interface SubagentRequest {
  title: string;
  prompt: string;
  role?: string;
  readonly?: boolean;
}

export interface SubagentResult {
  subagentThreadId?: string;
  status: "completed" | "failed" | "interrupted";
  summary: string;
}

export interface PlanningHooks {
  /** Called whenever the model updates its structured task/plan checklist. */
  onPlanUpdated?: (update: PlanUpdateInput) => void | Promise<void>;
  /** Called whenever the model proposes a full plan document (e.g. in Plan mode). */
  onPlanProposed?: (proposal: ProposedPlanInput) => void | Promise<void>;
  /** Blocks until the user answers structured multiple-choice or free-text questions. */
  askUserQuestion?: (
    questions: readonly UserQuestion[],
    signal: AbortSignal | undefined,
    call: { readonly id: string },
  ) => Promise<readonly UserQuestionAnswer[]>;
  /** Spawns and awaits a focused subagent run, returning its summary. */
  runSubagent?: (
    request: SubagentRequest,
    signal: AbortSignal | undefined,
  ) => Promise<SubagentResult>;
}

const ok = (text: string): AgentToolResult<ToolDetails> => ({
  content: [{ type: "text", text } satisfies TextContent],
  details: { truncated: false },
});

const definePlanningTool = <S extends TSchema>(tool: AgentTool<S, ToolDetails>): AgentTool<any, ToolDetails> =>
  tool as unknown as AgentTool<any, ToolDetails>;

export function createPlanningTools(hooks: PlanningHooks): AgentTool<any, ToolDetails>[] {
  const tools: AgentTool<any, ToolDetails>[] = [];

  if (hooks.onPlanUpdated !== undefined) {
    const onPlanUpdated = hooks.onPlanUpdated;
    tools.push(
      definePlanningTool({
        name: "update_plan",
        label: "update_plan",
        description:
          "Update the live task plan for the current turn. Use this to break non-trivial work into clear, ordered steps " +
          "and keep exactly one step marked in_progress as you complete each step.",
        parameters: Type.Object({
          explanation: Type.Optional(Type.String({ description: "Optional brief note explaining why the plan changed." })),
          plan: Type.Array(
            Type.Object({
              step: Type.String({ description: "Short, concrete description of the step." }),
              status: Type.Union([
                Type.Literal("pending"),
                Type.Literal("in_progress"),
                Type.Literal("completed"),
              ]),
            }),
            { minItems: 1, description: "Full ordered list of steps replacing the previous plan." },
          ),
        }),
        executionMode: "sequential",
        async execute(_id, params: { explanation?: string; plan: PlanStep[] }) {
          const cleaned: PlanStep[] = params.plan
            .map((item) => ({ step: item.step.trim(), status: item.status }))
            .filter((item) => item.step !== "");
          if (cleaned.length === 0) {
            throw new Error("update_plan: plan must include at least one non-empty step");
          }
          await onPlanUpdated({
            ...(params.explanation === undefined ? {} : { explanation: params.explanation }),
            plan: cleaned,
          });
          const done = cleaned.filter((item) => item.status === "completed").length;
          return ok(`Plan updated (${done}/${cleaned.length} completed).`);
        },
      }),
    );
  }

  if (hooks.onPlanProposed !== undefined) {
    const onPlanProposed = hooks.onPlanProposed;
    tools.push(
      definePlanningTool({
        name: "propose_plan",
        label: "propose_plan",
        description:
          "Publish a structured implementation plan in Markdown for the user to review and approve before making edits.",
        parameters: Type.Object({
          title: Type.Optional(Type.String({ description: "Short title for the plan." })),
          plan_markdown: Type.String({ description: "Complete, concrete Markdown plan covering scope, architecture, files, and verification." }),
        }),
        executionMode: "sequential",
        async execute(_id, params: { title?: string; plan_markdown: string }) {
          const planMarkdown = params.plan_markdown.trim();
          if (planMarkdown === "") {
            throw new Error("propose_plan: plan_markdown must not be empty");
          }
          await onPlanProposed({
            ...(params.title?.trim() ? { title: params.title.trim() } : {}),
            planMarkdown,
          });
          return ok("Plan proposed for user review.");
        },
      }),
    );
  }

  if (hooks.askUserQuestion !== undefined) {
    const askUserQuestion = hooks.askUserQuestion;
    tools.push(
      definePlanningTool({
        name: "ask_user_question",
        label: "ask_user_question",
        description:
          "Ask the user one or more focused multiple-choice clarifying questions when a missing product or architecture " +
          "decision would materially change the result. Put your recommended choice first.",
        parameters: Type.Object({
          questions: Type.Array(
            Type.Object({
              id: Type.String({ description: "Stable short identifier for this question." }),
              header: Type.String({ description: "Short category label (e.g. 'Storage', 'API')." }),
              question: Type.String({ description: "Clear question to ask the user." }),
              multi_select: Type.Optional(Type.Boolean({ description: "True if multiple options may be selected." })),
              options: Type.Array(
                Type.Object({
                  label: Type.String({ description: "Short option label." }),
                  description: Type.Optional(Type.String({ description: "Brief tradeoff or explanation for this option." })),
                }),
                { minItems: 2, description: "At least two concrete options." },
              ),
            }),
            { minItems: 1, maxItems: 6 },
          ),
        }),
        executionMode: "sequential",
        async execute(
          id,
          params: {
            questions: Array<{
              id: string;
              header: string;
              question: string;
              multi_select?: boolean;
              options: Array<{ label: string; description?: string }>;
            }>;
          },
          signal,
        ) {
          const normalized: UserQuestion[] = params.questions.map((q) => ({
            id: q.id,
            header: q.header,
            question: q.question,
            options: q.options.map((o) => ({
              label: o.label,
              ...(o.description === undefined ? {} : { description: o.description }),
            })),
            ...(q.multi_select === undefined ? {} : { multiSelect: q.multi_select }),
          }));
          const answers = await askUserQuestion(normalized, signal, { id });
          return ok(JSON.stringify({ answers }, null, 2));
        },
      }),
    );
  }

  if (hooks.runSubagent !== undefined) {
    const runSubagent = hooks.runSubagent;
    tools.push(
      definePlanningTool({
        name: "delegate_subagent",
        label: "delegate_subagent",
        description:
          "Delegate an independent research, verification, or implementation subtask to a focused subagent and return its summary.",
        parameters: Type.Object({
          title: Type.String({ description: "Short 3-6 word label for the subagent task." }),
          prompt: Type.String({ description: "Self-contained instructions and exact deliverable expected from the subagent." }),
          role: Type.Optional(Type.String({ description: "Optional role hint (e.g. 'Researcher', 'Reviewer', 'Implementer')." })),
          readonly: Type.Optional(Type.Boolean({ description: "True for read-only exploration/review tasks." })),
        }),
        executionMode: "parallel",
        async execute(_id, params: SubagentRequest, signal) {
          const outcome = await runSubagent(params, signal);
          const prefix = outcome.subagentThreadId ? `[subagent ${outcome.subagentThreadId} · ${outcome.status}]` : `[subagent · ${outcome.status}]`;
          return ok(`${prefix}\n${outcome.summary}`);
        },
      }),
    );
  }

  return tools;
}
