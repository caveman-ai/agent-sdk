/**
 * LiveEventCoalescer: batches consecutive high-frequency ephemeral streaming deltas
 * (`agent.message.delta`, `agent.thinking.delta`, `agent.tool_output.delta`, `plan.delta`)
 * within a configurable window (default 50ms) and flushes immediately before any
 * durable SessionEvent so strict causal ordering is always preserved.
 */
import { isEphemeralEvent, type EphemeralDeltaEvent, type LiveSessionEvent } from "./types.ts";

export interface LiveEventCoalescerOptions {
  /** Batching window in milliseconds (default `50`). Set `0` to flush on microtask/immediately. */
  readonly windowMs?: number;
  /** Maximum buffered delta characters before forcing an immediate flush (default `65536`). */
  readonly maxBufferChars?: number;
  /** Sink invoked with each ready event (durable or coalesced delta). */
  readonly onEmit: (event: LiveSessionEvent) => void;
}

function deltaKey(event: EphemeralDeltaEvent): string {
  switch (event.type) {
    case "agent.message.delta":
      return `msg:${event.data.turn_id ?? ""}:${event.data.item_id ?? ""}`;
    case "agent.thinking.delta":
      return `think:${event.data.turn_id ?? ""}:${event.data.item_id ?? ""}`;
    case "agent.tool_use.delta":
      return `tooluse:${event.data.id}`;
    case "agent.tool_output.delta":
      return `tool:${event.data.tool_use_id}:${event.data.stream ?? "combined"}`;
    case "agent.ui.block.delta":
      return `ui:${event.data.id}`;
    case "plan.delta":
      return `plan:${event.data.plan_id}`;
  }
}

function deltaSize(event: EphemeralDeltaEvent): number {
  return event.type === "agent.ui.block.delta" ? event.data.fallback_markdown.length : event.data.delta.length;
}

function mergeDelta(a: EphemeralDeltaEvent, b: EphemeralDeltaEvent): EphemeralDeltaEvent {
  if (a.type === "agent.message.delta" && b.type === "agent.message.delta") {
    return {
      seq: b.seq,
      type: "agent.message.delta",
      created_at: b.created_at,
      data: {
        delta: a.data.delta + b.data.delta,
        ...(b.data.turn_id === undefined ? {} : { turn_id: b.data.turn_id }),
        ...(b.data.item_id === undefined ? {} : { item_id: b.data.item_id }),
      },
    };
  }
  if (a.type === "agent.thinking.delta" && b.type === "agent.thinking.delta") {
    return {
      seq: b.seq,
      type: "agent.thinking.delta",
      created_at: b.created_at,
      data: {
        delta: a.data.delta + b.data.delta,
        ...(b.data.turn_id === undefined ? {} : { turn_id: b.data.turn_id }),
        ...(b.data.item_id === undefined ? {} : { item_id: b.data.item_id }),
      },
    };
  }
  if (a.type === "agent.tool_use.delta" && b.type === "agent.tool_use.delta") {
    return {
      seq: b.seq,
      type: "agent.tool_use.delta",
      created_at: b.created_at,
      data: {
        id: b.data.id,
        ...(b.data.name === undefined ? (a.data.name === undefined ? {} : { name: a.data.name }) : { name: b.data.name }),
        delta: a.data.delta + b.data.delta,
        ...(b.data.turn_id === undefined ? {} : { turn_id: b.data.turn_id }),
      },
    };
  }
  if (a.type === "agent.tool_output.delta" && b.type === "agent.tool_output.delta") {
    return {
      seq: b.seq,
      type: "agent.tool_output.delta",
      created_at: b.created_at,
      data: {
        tool_use_id: b.data.tool_use_id,
        delta: a.data.delta + b.data.delta,
        ...(b.data.stream === undefined ? {} : { stream: b.data.stream }),
      },
    };
  }
  if (a.type === "agent.ui.block.delta" && b.type === "agent.ui.block.delta") {
    // Latest compiled partial snapshot supersedes the previous one for the same block id.
    return b;
  }
  if (a.type === "plan.delta" && b.type === "plan.delta") {
    return {
      seq: b.seq,
      type: "plan.delta",
      created_at: b.created_at,
      data: {
        plan_id: b.data.plan_id,
        delta: a.data.delta + b.data.delta,
      },
    };
  }
  return b;
}

export class LiveEventCoalescer {
  private readonly windowMs: number;
  private readonly maxBufferChars: number;
  private readonly onEmit: (event: LiveSessionEvent) => void;
  private pending: EphemeralDeltaEvent | null = null;
  private pendingKey: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: LiveEventCoalescerOptions) {
    this.windowMs = Math.max(0, options.windowMs ?? 50);
    this.maxBufferChars = Math.max(256, options.maxBufferChars ?? 65_536);
    this.onEmit = options.onEmit;
  }

  push(event: LiveSessionEvent): void {
    if (this.disposed) return;

    if (!isEphemeralEvent(event)) {
      // Flush any buffered delta before a durable event to preserve exact ordering.
      this.flush();
      // A listener can unsubscribe while receiving the buffered delta.
      if (!this.disposed) this.onEmit(event);
      return;
    }

    const key = deltaKey(event);
    if (this.pending !== null && this.pendingKey === key) {
      this.pending = mergeDelta(this.pending, event);
      if (deltaSize(this.pending) >= this.maxBufferChars) {
        this.flush();
      }
      return;
    }

    if (this.pending !== null) {
      this.flush();
      if (this.disposed) return;
    }

    this.pending = event;
    this.pendingKey = key;

    if (this.windowMs === 0 || deltaSize(event) >= this.maxBufferChars) {
      this.flush();
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.windowMs);
    if (typeof (this.timer as { unref?: () => void }).unref === "function") {
      (this.timer as { unref: () => void }).unref();
    }
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending === null) return;
    const ready = this.pending;
    this.pending = null;
    this.pendingKey = null;
    this.onEmit(ready);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.flush();
  }
}
