// The one translation from Harness's events to the Session Protocol. Both in-process hosts (runInProcess and
// createInProcessBackend) use it, so a session says the same things in the same order whichever host runs it.

import type { SessionEvent as HarnessSessionEvent, TurnUsage } from "@caveman-ai/harness";
import { extractStreamingUiBlocks, type EphemeralDeltaEvent, type SessionEvent, type Usage } from "./types.ts";

export interface HarnessEventSink {
  readonly emit: (type: SessionEvent["type"], data: unknown) => void;
  readonly emitDelta: (type: EphemeralDeltaEvent["type"], data: unknown) => void;
  /** Carried on every event that has a turn. */
  readonly turnId?: string;
}

export interface HarnessEventTranslator {
  readonly push: (event: HarnessSessionEvent) => void;
  /** Says the turn's final text when no message said it. */
  readonly finish: (finalText: string) => void;
}

/** Harness's usage in protocol terms. `input_tokens` counts neither cache reads nor cache writes. */
export const usageOfTurn = (usage: TurnUsage): Usage => ({
  input_tokens: usage.input,
  output_tokens: usage.output,
  cache_read_tokens: usage.cacheRead,
  cache_write_tokens: usage.cacheWrite,
  cost_usd: usage.costUsd ?? 0,
});

const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

const combine = (a: Usage, b: Usage, sign: 1 | -1): Usage => ({
  input_tokens: a.input_tokens + sign * b.input_tokens,
  output_tokens: a.output_tokens + sign * b.output_tokens,
  cache_read_tokens: a.cache_read_tokens + sign * b.cache_read_tokens,
  ...(a.cache_write_tokens === undefined && b.cache_write_tokens === undefined
    ? {}
    : { cache_write_tokens: (a.cache_write_tokens ?? 0) + sign * (b.cache_write_tokens ?? 0) }),
  cost_usd: round(a.cost_usd + sign * b.cost_usd),
});

export const addUsage = (a: Usage, b: Usage): Usage => combine(a, b, 1);

/** What was used between two cumulative counts of one session. */
export const usageSince = (before: Usage, after: Usage): Usage => combine(after, before, -1);

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("");
}

export function createHarnessEventTranslator(sink: HarnessEventSink): HarnessEventTranslator {
  const turn = sink.turnId === undefined ? {} : { turn_id: sink.turnId };
  let messageOrdinal = 0;
  let lastText = "";
  const messageBuffers = new Map<string, string>();
  const uiSnapshots = new Map<string, string>();
  const toolOutputLengths = new Map<string, number>();

  const emitUiDiffs = (itemId: string, fullText: string) => {
    if (!fullText.includes("```") && !fullText.includes("~~~")) return;
    for (const block of extractStreamingUiBlocks(fullText, { streaming: true, idPrefix: itemId })) {
      const fingerprint = JSON.stringify(block);
      if (uiSnapshots.get(block.id) === fingerprint) continue;
      uiSnapshots.set(block.id, fingerprint);
      sink.emitDelta("agent.ui.block.delta", { ...block, ...turn });
    }
  };

  const emitMessage = (itemId: string | undefined, text: string, uiPrefix: string) => {
    sink.emit("agent.message", { ...(itemId === undefined ? {} : { item_id: itemId }), text, ...turn });
    for (const block of extractStreamingUiBlocks(text, { streaming: false, idPrefix: uiPrefix })) {
      sink.emit("agent.ui.block", { ...block, ...turn });
    }
  };

  const onPi = (event: any) => {
    switch (event.type) {
      case "message_start":
        if (event.message?.role === "assistant") messageOrdinal += 1;
        return;
      case "message_update": {
        const update = event.assistantMessageEvent;
        if (typeof update?.delta !== "string" || update.delta === "") return;
        const index = typeof update.contentIndex === "number" ? update.contentIndex : 0;
        const itemId = `m${messageOrdinal}:c${index}`;
        if (update.type === "text_delta") {
          sink.emitDelta("agent.message.delta", { item_id: itemId, delta: update.delta, ...turn });
          const text = (messageBuffers.get(itemId) ?? "") + update.delta;
          messageBuffers.set(itemId, text);
          emitUiDiffs(itemId, text);
        } else if (update.type === "thinking_delta") {
          sink.emitDelta("agent.thinking.delta", { item_id: itemId, delta: update.delta, ...turn });
        } else if (update.type === "toolcall_delta") {
          const call = update.partial?.content?.[index];
          // Without the provider's id nothing later could be matched to these arguments; agent.tool_use says them whole.
          if (typeof call?.id !== "string" || call.id === "") return;
          sink.emitDelta("agent.tool_use.delta", {
            id: call.id,
            ...(typeof call.name === "string" && call.name !== "" ? { name: call.name } : {}),
            delta: update.delta,
            ...turn,
          });
        }
        return;
      }
      case "message_end": {
        if (event.message?.role !== "assistant") return;
        if (event.message.stopReason === "error" || event.message.stopReason === "aborted") return;
        const content: any[] = Array.isArray(event.message.content) ? event.message.content : [];
        let joined = "";
        for (const [index, block] of content.entries()) {
          const itemId = `m${messageOrdinal}:c${index}`;
          if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim() !== "") {
            sink.emit("agent.thinking", { item_id: itemId, text: block.thinking, ...turn });
          } else if (block?.type === "text" && typeof block.text === "string") {
            joined += block.text;
            if (block.text.trim() !== "") emitMessage(itemId, block.text, itemId);
          }
        }
        if (joined.trim() !== "") lastText = joined;
        return;
      }
      case "tool_execution_start": {
        const id = String(event.toolCallId ?? "");
        toolOutputLengths.set(id, 0);
        sink.emit("agent.tool_use", { id, name: String(event.toolName ?? ""), input: event.args ?? {}, ...turn });
        return;
      }
      case "tool_execution_update": {
        const id = String(event.toolCallId ?? "");
        const sent = toolOutputLengths.get(id) ?? 0;
        const own = event.partialResult?.details?.delta;
        // A tool that says its own delta is believed; one that restates its output so far is cut to what is new.
        const delta = typeof own === "string" && own !== "" ? own : contentText(event.partialResult?.content).slice(sent);
        if (delta === "") return;
        toolOutputLengths.set(id, sent + delta.length);
        sink.emitDelta("agent.tool_output.delta", { tool_use_id: id, delta, stream: "combined" });
        return;
      }
      case "tool_execution_end": {
        const id = String(event.toolCallId ?? "");
        toolOutputLengths.delete(id);
        sink.emit("agent.tool_result", { tool_use_id: id, is_error: Boolean(event.isError), output: event.result ?? "", ...turn });
        return;
      }
      default:
    }
  };

  return {
    push: (event) => {
      if (event.type === "pi") return onPi(event.event);
      if (event.type === "gate_requested") {
        const { gateId, tool, action, risk, summary, input } = event.request;
        sink.emit("gate.requested", { gate_id: gateId, tool, action, risk, summary, input });
      } else if (event.type === "gate_decided") {
        const { gateId, status, reason, decidedBy } = event.decision;
        sink.emit("gate.decided", {
          gate_id: gateId,
          tool: event.request.tool,
          status,
          ...(reason === undefined ? {} : { reason }),
          ...(decidedBy === undefined ? {} : { decided_by: decidedBy }),
        });
      }
    },
    finish: (finalText) => {
      if (finalText !== "" && finalText !== lastText) emitMessage(undefined, finalText, `m${messageOrdinal}:final`);
    },
  };
}
