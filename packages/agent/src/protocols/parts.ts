// A run's events as the parts every streaming protocol speaks in: messages, reasoning and tool calls that open, grow
// and close. Live deltas and the durable events that restate them become one account here, once, so a protocol's own
// file only names things.

import type { LiveSessionEvent, SessionEvent } from "../types.ts";

export type ToolContent = { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export type RunPart =
  /** The model begins another message: the first of the run, or one that follows tool results. */
  | { readonly type: "step" }
  | { readonly type: "text-start" | "reasoning-start"; readonly id: string }
  | { readonly type: "text-delta" | "reasoning-delta"; readonly id: string; readonly delta: string }
  | { readonly type: "text-end" | "reasoning-end"; readonly id: string; readonly text: string }
  | { readonly type: "tool-start"; readonly id: string; readonly name: string }
  | { readonly type: "tool-args"; readonly id: string; readonly delta: string }
  /** The call's input is whole. */
  | { readonly type: "tool-call"; readonly id: string; readonly name: string; readonly input: unknown }
  | { readonly type: "tool-output"; readonly id: string; readonly delta: string }
  | { readonly type: "tool-result"; readonly id: string; readonly text: string; readonly content: ReadonlyArray<ToolContent>; readonly output: unknown; readonly isError: boolean }
  /** Anything else the session said, as it said it. */
  | { readonly type: "event"; readonly event: SessionEvent };

export interface PartAssembler {
  push(event: LiveSessionEvent): ReadonlyArray<RunPart>;
  /** Closes what the run left open: it stopped mid-message, or mid-call. */
  close(): ReadonlyArray<RunPart>;
}

interface OpenCall {
  name: string | undefined;
  args: string;
  sent: number;
  started: boolean;
}

/** What a tool returned: its text, and its content when it returned content parts. */
export function toolOutput(output: unknown): { readonly text: string; readonly content: ReadonlyArray<ToolContent> } {
  const parts = typeof output === "object" && output !== null ? (output as { content?: unknown }).content : undefined;
  if (Array.isArray(parts)) {
    const content = parts.flatMap((part): Array<ToolContent> => {
      if (part?.type === "text" && typeof part.text === "string") return [{ type: "text", text: part.text }];
      if (part?.type === "image" && typeof part.data === "string") return [{ type: "image", data: part.data, mimeType: String(part.mimeType ?? "image/png") }];
      return [];
    });
    return { content, text: content.map((part) => (part.type === "text" ? part.text : "")).join("") };
  }
  const text = typeof output === "string" ? output : output === undefined ? "" : JSON.stringify(output);
  return { text, content: [{ type: "text", text }] };
}

const parsed = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
};

/** `turnId` makes ids unique across a thread: a turn numbers its messages from one. */
export function createPartAssembler(turnId: string): PartAssembler {
  const open = { text: new Map<string, string>(), reasoning: new Map<string, string>() };
  /** Calls whose arguments are arriving, in the order the model made them. */
  const calls = new Map<string, OpenCall>();
  /** Calls made and not yet answered. */
  const running = new Set<string>();
  let anonymous = 0;
  let needsStep = true;

  const step = (out: Array<RunPart>): void => {
    if (needsStep) out.push({ type: "step" });
    needsStep = false;
  };

  const idOf = (itemId: string | undefined): string => (itemId === undefined ? `${turnId}:a${anonymous}` : `${turnId}:${itemId}`);

  const grow = (kind: "text" | "reasoning", itemId: string | undefined, delta: string, out: Array<RunPart>): void => {
    if (delta === "") return;
    const id = idOf(itemId);
    const sent = open[kind].get(id);
    if (sent === undefined) {
      step(out);
      out.push({ type: `${kind}-start`, id });
    }
    open[kind].set(id, (sent ?? "") + delta);
    out.push({ type: `${kind}-delta`, id, delta });
  };

  /** The whole text: says what the deltas did not, then closes. */
  const finish = (kind: "text" | "reasoning", itemId: string | undefined, text: string, out: Array<RunPart>): void => {
    const id = idOf(itemId);
    const sent = open[kind].get(id) ?? "";
    if (text.startsWith(sent)) grow(kind, itemId, text.slice(sent.length), out);
    if (open[kind].delete(id)) out.push({ type: `${kind}-end`, id, text });
    if (itemId === undefined) anonymous += 1;
  };

  /**
   * Streams the arguments of the next call to be made. One behind a call still unanswered waits: that call can park the
   * turn, and a caller shown the next would wait on a call no one has made.
   */
  const stream = (out: Array<RunPart>): void => {
    const [first] = calls;
    if (first === undefined || running.size > 0) return;
    const [id, call] = first;
    if (call.name === undefined) return;
    if (!call.started) {
      step(out);
      out.push({ type: "tool-start", id, name: call.name });
      call.started = true;
    }
    if (call.args.length > call.sent) {
      out.push({ type: "tool-args", id, delta: call.args.slice(call.sent) });
      call.sent = call.args.length;
    }
  };

  return {
    push(event) {
      const out: Array<RunPart> = [];
      switch (event.type) {
        case "agent.message.delta":
          grow("text", event.data.item_id, event.data.delta, out);
          break;
        case "agent.thinking.delta":
          grow("reasoning", event.data.item_id, event.data.delta, out);
          break;
        case "agent.message":
          finish("text", event.data.item_id, event.data.text, out);
          break;
        case "agent.thinking":
          finish("reasoning", event.data.item_id, event.data.text, out);
          break;
        case "agent.tool_use.delta": {
          const call = calls.get(event.data.id) ?? { name: undefined, args: "", sent: 0, started: false };
          calls.set(event.data.id, call);
          call.name ??= event.data.name;
          call.args += event.data.delta;
          stream(out);
          break;
        }
        case "agent.tool_use": {
          const { id, name, input } = event.data;
          const call = calls.get(id);
          calls.delete(id);
          if (call?.started !== true) {
            step(out);
            out.push({ type: "tool-start", id, name });
          }
          const args = call === undefined || call.args === "" ? JSON.stringify(input ?? {}) : call.args;
          if (args.length > (call?.sent ?? 0)) out.push({ type: "tool-args", id, delta: args.slice(call?.sent ?? 0) });
          out.push({ type: "tool-call", id, name, input });
          running.add(id);
          break;
        }
        case "agent.tool_output.delta":
          out.push({ type: "tool-output", id: event.data.tool_use_id, delta: event.data.delta });
          break;
        case "agent.tool_result":
          needsStep = true;
          running.delete(event.data.tool_use_id);
          out.push({ type: "tool-result", id: event.data.tool_use_id, ...toolOutput(event.data.output), output: event.data.output, isError: event.data.is_error });
          stream(out);
          break;
        case "agent.ui.block.delta":
        case "plan.delta":
          // Snapshots of what the durable event will say whole.
          break;
        default:
          out.push({ type: "event", event });
      }
      return out;
    },
    close() {
      const out: Array<RunPart> = [];
      for (const kind of ["reasoning", "text"] as const) {
        for (const [id, text] of open[kind]) out.push({ type: `${kind}-end`, id, text });
        open[kind].clear();
      }
      for (const [id, call] of calls) {
        if (call.started) out.push({ type: "tool-call", id, name: call.name!, input: parsed(call.args) });
      }
      calls.clear();
      return out;
    },
  };
}
