// Answers to a parked turn's asks, from whatever shape a protocol carried them in. An answer that does not plainly
// allow a call refuses it.

import type { ApprovalAsk, Ask, AskReply, QuestionAsk } from "../types.ts";
import { isRecord } from "./protocol.ts";

/** What the ask is known by to a caller that shows tool calls: the call itself, or the ask when no call stands for it. */
export const askCallId = (ask: Ask): string => ask.tool_use_id ?? ask.ask_id;

export const approvalReply = (ask: Ask, approved: boolean, message?: unknown): AskReply => ({
  type: "user.approval",
  ask_id: ask.ask_id,
  decision: approved ? "allow" : "deny",
  ...(typeof message === "string" && message !== "" ? { message } : {}),
});

export const toolReply = (ask: Ask, output: unknown, isError = false): AskReply => ({
  type: "user.tool_result",
  ask_id: ask.ask_id,
  content: typeof output === "string" ? output : output === undefined ? "" : JSON.stringify(output),
  is_error: isError,
});

/** An answer's words. Whoever asked for a number or a yes reads it back out of them. */
const wordsOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;

/** Text, or answers by question id (bare, or under `answers`). */
export function questionReply(ask: QuestionAsk, answer: unknown): AskReply {
  const given = isRecord(answer) && isRecord(answer.answers) ? answer.answers : answer;
  const answers: Record<string, string | ReadonlyArray<string>> = {};
  if (isRecord(given)) {
    for (const { id } of ask.questions ?? []) {
      const words = Array.isArray(given[id]) ? given[id].map(String) : wordsOf(given[id]);
      if (words !== undefined) answers[id] = words;
    }
  }
  const text =
    typeof answer === "string"
      ? answer
      : isRecord(answer) && typeof answer.text === "string"
        ? answer.text
        : Object.values(answers).flat().join(", ") || JSON.stringify(answer ?? "");
  return { type: "user.answer", ask_id: ask.ask_id, text, answers };
}

/** Closes an ask its caller will not answer; the agent reads why. */
export const declined = (ask: Ask, why: string): AskReply =>
  ask.kind === "approval" ? approvalReply(ask, false, why) : ask.kind === "tool" ? toolReply(ask, why, true) : { type: "user.answer", ask_id: ask.ask_id, text: why };

/** An answer to an ask that is no longer open: the runtime says whether its turn went on without it. */
export const lateReply = (askId: string): AskReply => ({ type: "user.answer", ask_id: askId, text: "" });

export const askMessage = (ask: ApprovalAsk | QuestionAsk): string =>
  ask.question ?? (ask.kind === "approval" && ask.name !== undefined ? `Allow ${ask.name}?` : "Allow this action?");

/**
 * The answer a question takes, as a schema a client can build a form from. Its options are examples, as a person may
 * always say something else; `choices: "only"` makes them the only answers, for a form that shows nothing else.
 */
export function questionSchema(ask: QuestionAsk, options: { readonly choices?: "only" } = {}): Record<string, unknown> {
  const offered = (labels: ReadonlyArray<string> | undefined) => (labels === undefined || labels.length === 0 ? {} : { [options.choices === "only" ? "enum" : "examples"]: labels });
  const questions = ask.questions ?? [];
  if (questions.length === 0) {
    return {
      type: "object",
      properties: { text: { type: "string", description: ask.question, ...offered(ask.options) } },
      required: ["text"],
    };
  }
  return {
    type: "object",
    properties: Object.fromEntries(
      questions.map((question) => {
        const choice = { type: "string", ...offered(question.options?.map((option) => option.label)) };
        return [question.id, { ...(question.multi_select === true ? { type: "array", items: choice } : choice), description: question.question }];
      }),
    ),
    required: questions.map((question) => question.id),
  };
}
