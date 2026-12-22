// The consuming half of AG-UI 1.0 (https://docs.ag-ui.com/spec/1.0/basic/processing): what to drop, what to translate
// from before 1.0, and what must fail a run. What comes out is spelled one way and in an order that makes sense.

import { CavemanError } from "../types.ts";
import { isRecord } from "./protocol.ts";

export type AgUiFrame = Record<string, any>;

export interface AgUiReader {
  /** The events one frame stands for: none for a type this version does not know, several for a chunk. */
  take(frame: AgUiFrame): ReadonlyArray<AgUiFrame>;
  /** Ends the stream. Throws when it ended before its last run did. */
  end(): ReadonlyArray<AgUiFrame>;
}

const broken = (why: string): CavemanError => new CavemanError("protocol_error", `The AG-UI agent broke the protocol: ${why}.`);

/** Every event of 1.0, with the text each cannot go without. */
const REQUIRED: Readonly<Record<string, ReadonlyArray<string>>> = {
  RUN_STARTED: ["threadId", "runId"],
  RUN_FINISHED: ["threadId", "runId"],
  RUN_ERROR: ["message"],
  STEP_STARTED: ["stepName"],
  STEP_FINISHED: ["stepName"],
  TEXT_MESSAGE_START: ["messageId"],
  TEXT_MESSAGE_CONTENT: ["messageId", "delta"],
  TEXT_MESSAGE_END: ["messageId"],
  TEXT_MESSAGE_CHUNK: [],
  TOOL_CALL_START: ["toolCallId", "toolCallName"],
  TOOL_CALL_ARGS: ["toolCallId", "delta"],
  TOOL_CALL_END: ["toolCallId"],
  TOOL_CALL_CHUNK: [],
  TOOL_CALL_RESULT: ["messageId", "toolCallId"],
  REASONING_START: ["messageId"],
  REASONING_MESSAGE_START: ["messageId"],
  REASONING_MESSAGE_CONTENT: ["messageId", "delta"],
  REASONING_MESSAGE_END: ["messageId"],
  REASONING_MESSAGE_CHUNK: [],
  REASONING_END: ["messageId"],
  REASONING_ENCRYPTED_VALUE: ["subtype", "entityId", "encryptedValue"],
  STATE_SNAPSHOT: [],
  STATE_DELTA: [],
  MESSAGES_SNAPSHOT: [],
  ACTIVITY_SNAPSHOT: ["messageId", "activityType"],
  ACTIVITY_DELTA: ["messageId", "activityType"],
  SUBAGENT_STARTED: ["subagentRunId", "name"],
  SUBAGENT_FINISHED: ["subagentRunId"],
  SUBAGENT_ERROR: ["subagentRunId", "message"],
  RAW: [],
  CUSTOM: ["name"],
};
const TEXT_FIELDS = ["messageId", "toolCallId", "toolCallName", "parentMessageId", "subagentRunId", "delta", "role", "code"];
const TEXT_ROLES = ["developer", "system", "assistant", "user"];

/** What agents said before 1.0, when thinking named no message. */
const RENAMED: Readonly<Record<string, string>> = {
  THINKING_START: "REASONING_START",
  THINKING_END: "REASONING_END",
  THINKING_TEXT_MESSAGE_START: "REASONING_MESSAGE_START",
  THINKING_TEXT_MESSAGE_CONTENT: "REASONING_MESSAGE_CONTENT",
  THINKING_TEXT_MESSAGE_END: "REASONING_MESSAGE_END",
};

type Kind = "TEXT_MESSAGE" | "TOOL_CALL" | "REASONING_MESSAGE";
const CHUNK = /^(TEXT_MESSAGE|TOOL_CALL|REASONING_MESSAGE)_CHUNK$/;
const ID_FIELD = { TEXT_MESSAGE: "messageId", TOOL_CALL: "toolCallId", REASONING_MESSAGE: "messageId" } as const;

/** Each event that opens something, what it opens, and how the events that go on with it and close it are spelled. */
const SPANS: ReadonlyArray<{ readonly name: string; readonly field: string; readonly open: string; readonly on?: string; readonly close: string }> = [
  { name: "text message", field: "messageId", open: "TEXT_MESSAGE_START", on: "TEXT_MESSAGE_CONTENT", close: "TEXT_MESSAGE_END" },
  { name: "tool call", field: "toolCallId", open: "TOOL_CALL_START", on: "TOOL_CALL_ARGS", close: "TOOL_CALL_END" },
  { name: "reasoning message", field: "messageId", open: "REASONING_MESSAGE_START", on: "REASONING_MESSAGE_CONTENT", close: "REASONING_MESSAGE_END" },
  { name: "reasoning span", field: "messageId", open: "REASONING_START", close: "REASONING_END" },
  { name: "step", field: "stepName", open: "STEP_STARTED", close: "STEP_FINISHED" },
];

function assertShape(frame: AgUiFrame): void {
  const { type } = frame;
  for (const field of REQUIRED[type]!) if (typeof frame[field] !== "string") throw broken(`${type} needs ${field}`);
  // STATE_DELTA's delta is a patch.
  for (const field of TEXT_FIELDS) if (frame[field] !== undefined && typeof frame[field] !== "string" && !(type === "STATE_DELTA" && field === "delta")) throw broken(`${type} carries a ${field} that is not text`);
  const roles = type.startsWith("TEXT_MESSAGE") ? TEXT_ROLES : type === "REASONING_MESSAGE_START" ? ["reasoning"] : type === "TOOL_CALL_RESULT" ? ["tool"] : undefined;
  if (roles !== undefined && frame.role !== undefined && !roles.includes(frame.role)) throw broken(`${type} cannot have the role ${JSON.stringify(frame.role)}`);
  if (type === "TOOL_CALL_RESULT" && typeof frame.content !== "string" && !Array.isArray(frame.content)) throw broken("TOOL_CALL_RESULT needs content");
  if (type === "MESSAGES_SNAPSHOT" && !(Array.isArray(frame.messages) && frame.messages.every((message: unknown) => isRecord(message) && typeof message.id === "string"))) throw broken("MESSAGES_SNAPSHOT needs messages");
  if (type === "STATE_DELTA" && !Array.isArray(frame.delta)) throw broken("STATE_DELTA needs a patch");
  if ((type === "RUN_FINISHED" || type === "SUBAGENT_FINISHED") && frame.outcome !== undefined && !isRecord(frame.outcome)) throw broken(`${type} carries an outcome that is not one`);
}

export function createAgUiReader(): AgUiReader {
  let run: "none" | "active" | "finished" | "failed" = "none";
  let thoughts = 0;
  /** The message or call chunks are adding to. */
  let chunked: { readonly kind: Kind; readonly id: string; readonly opener: AgUiFrame } | undefined;
  /** What the run has open, by span and id, and whose it is. */
  const open = new Map<string, string | undefined>();
  const subagents = { active: new Set<string>(), ended: new Set<string>() };

  const reset = () => {
    open.clear();
    subagents.active.clear();
    subagents.ended.clear();
  };

  /** Refuses an event that makes no sense where it comes. */
  const verify = (event: AgUiFrame): AgUiFrame => {
    const { type } = event;
    if (type === "RUN_STARTED") {
      if (run === "active") throw broken("a run started inside another");
      run = "active";
      reset();
      return event;
    }
    if (type === "RUN_ERROR") {
      if (run === "failed") throw broken("a run failed twice");
      run = "failed";
      reset();
      return event;
    }
    if (run !== "active") throw broken(run === "none" ? `it began with ${type}` : `${type} came after its run had ended`);

    for (const span of SPANS) {
      if (type !== span.open && type !== span.on && type !== span.close) continue;
      // Steps are each agent's own: a parent and a subagent may have one of the same name.
      const key = `${span.name}:${event[span.field]}${span.name === "step" ? `:${event.subagentRunId ?? ""}` : ""}`;
      if (type === span.open) {
        if (open.has(key)) throw broken(`the ${span.name} ${event[span.field]} was opened twice`);
        open.set(key, event.subagentRunId);
        return event;
      }
      if (!open.has(key)) throw broken(`${type} goes on with no open ${span.name}`);
      if (event.subagentRunId !== undefined && event.subagentRunId !== open.get(key)) throw broken(`${type} names another agent than opened its ${span.name}`);
      if (type === span.close) open.delete(key);
      return event;
    }

    if (type === "SUBAGENT_STARTED") {
      if (subagents.active.has(event.subagentRunId) || subagents.ended.has(event.subagentRunId)) throw broken(`the subagent ${event.subagentRunId} started twice`);
      subagents.active.add(event.subagentRunId);
    } else if (type === "SUBAGENT_FINISHED" || type === "SUBAGENT_ERROR") {
      if (!subagents.active.delete(event.subagentRunId)) throw broken(`the subagent ${event.subagentRunId} ended without starting`);
      subagents.ended.add(event.subagentRunId);
    } else if (type === "RUN_FINISHED") {
      const [left] = [...open.keys(), ...[...subagents.active].map((id) => `subagent:${id}`)];
      if (left !== undefined) throw broken(`its run finished with an open ${left.replace(":", " ")}`);
      run = "finished";
    }
    return event;
  };

  const closeChunk = (): ReadonlyArray<AgUiFrame> => {
    if (chunked === undefined) return [];
    const { kind, id } = chunked;
    chunked = undefined;
    return [verify({ type: `${kind}_END`, [ID_FIELD[kind]]: id })];
  };

  /** A chunk is its message's start, content and end in fewer words. */
  const expand = (kind: Kind, frame: AgUiFrame): ReadonlyArray<AgUiFrame> => {
    const field = ID_FIELD[kind];
    const id = frame[field] ?? (chunked?.kind === kind ? chunked.id : undefined);
    if (id === undefined) throw broken(`the first ${frame.type} names no ${field}`);
    const events: Array<AgUiFrame> = [];
    if (chunked?.kind === kind && chunked.id === id) {
      for (const same of ["role", "toolCallName", "parentMessageId", "subagentRunId"]) {
        if (frame[same] !== undefined && frame[same] !== chunked.opener[same]) throw broken(`a ${frame.type} changes its ${same}`);
      }
    } else {
      if (kind === "TOOL_CALL" && frame.toolCallName === undefined) throw broken("the first TOOL_CALL_CHUNK names no toolCallName");
      events.push(...closeChunk());
      const { delta: _delta, ...opener } = frame;
      events.push(verify({ ...opener, type: `${kind}_START`, [field]: id }));
      chunked = { kind, id, opener };
    }
    if (frame.delta) events.push(verify({ type: kind === "TOOL_CALL" ? "TOOL_CALL_ARGS" : `${kind}_CONTENT`, [field]: id, delta: frame.delta }));
    return events;
  };

  /** One spelling: no nulls where a field may be left out, and none of the names 1.0 retired. */
  const canonical = (frame: AgUiFrame): AgUiFrame => {
    const event = Object.fromEntries(Object.entries(frame).filter(([key, value]) => value !== null || key === "value" || key === "snapshot" || key === "event"));
    const renamed = RENAMED[event.type];
    if (renamed === undefined) return event;
    if (renamed === "REASONING_START") thoughts += 1;
    return { ...event, type: renamed, messageId: `thinking_${thoughts}` };
  };

  return {
    take(raw) {
      const frame = canonical(raw);
      if (!Object.hasOwn(REQUIRED, frame.type)) return [];
      assertShape(frame);
      // An aside, not the end of what it interrupts.
      if (frame.type === "RAW") return [];
      const kind = CHUNK.exec(frame.type)?.[1] as Kind | undefined;
      return kind === undefined ? [...closeChunk(), verify(frame)] : expand(kind, frame);
    },
    end() {
      const last = run === "active" ? closeChunk() : [];
      if (run === "none" || run === "active") throw new CavemanError("transport_failed", "The AG-UI agent's stream ended before its run did.");
      return last;
    },
  };
}
