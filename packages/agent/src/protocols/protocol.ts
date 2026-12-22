// What a wire protocol is to the agent server: routes it answers, and a codec between its frames and a thread's runs.
// Behavior (turns, parking, history, tools) lives in the thread runtime; a protocol only translates.

import type { ThreadRun, ThreadRunInput, ThreadRunOutcome, ThreadRuntime } from "../thread-runtime.ts";
import { CavemanError, type LiveSessionEvent } from "../types.ts";

export interface ProtocolRequest {
  readonly request: Request;
  /** The path under the server's base path, with no trailing slash. */
  readonly path: string;
  readonly host: ProtocolHost;
}

/** The runtime as one caller may use it: a thread that is not theirs does not exist. */
export interface ProtocolHost {
  readonly runtime: ThreadRuntime;
  /** Runs a thread the caller owns, or a new one that becomes theirs. */
  readonly run: (threadId: string, input: ThreadRunInput) => Promise<ThreadRun>;
  /** Throws `thread_not_found` for a thread the caller does not own. */
  readonly assertOwned: (threadId: string) => Promise<void>;
  /** Whether a thread exists that the caller owns. */
  readonly owns: (threadId: string) => Promise<boolean>;
  /** Whether the server lets pages of this web origin call it, for a protocol that has to refuse the others. */
  readonly allowsOrigin: (origin: string) => boolean;
  /** The request body as JSON, within the server's size limit. */
  readonly json: () => Promise<Record<string, any>>;
}

export interface AgentProtocol {
  readonly name: string;
  /** Documents anyone may read before they say who they are, by path: how to reach the agent, and what to sign in with. */
  readonly discovery?: Readonly<Record<string, unknown>>;
  /** Answers a request that is this protocol's, or says it is not. */
  handle(request: ProtocolRequest): Promise<Response | undefined>;
}

/** Turns one run into a protocol's frames. */
export interface RunEncoder<Frame> {
  start(): ReadonlyArray<Frame>;
  event(event: LiveSessionEvent): ReadonlyArray<Frame>;
  end(outcome: ThreadRunOutcome): ReadonlyArray<Frame>;
}

export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
} as const;

const KEEPALIVE_MS = 15_000;

/** Every frame of a run, in order. */
export async function* encodeRun<Frame>(run: ThreadRun, encoder: RunEncoder<Frame>): AsyncGenerator<Frame> {
  yield* encoder.start();
  for await (const event of run.events) yield* encoder.event(event);
  yield* encoder.end(await run.outcome);
}

/** Streams `frames` as server-sent events. A reader that goes away stops the frames, and `onGone` hears of it. */
export function sse(
  frames: AsyncIterable<unknown>,
  options: { readonly headers?: Readonly<Record<string, string>>; readonly last?: string; readonly onGone?: () => void } = {},
): Response {
  const encoder = new TextEncoder();
  const iterator = frames[Symbol.asyncIterator]();
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      keepalive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": keep-alive\n\n"));
        } catch {
          clearInterval(keepalive);
        }
      }, KEEPALIVE_MS);
      (keepalive as { unref?: () => void }).unref?.();
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (!next.done) return controller.enqueue(encoder.encode(`data: ${JSON.stringify(next.value)}\n\n`));
        if (options.last !== undefined) controller.enqueue(encoder.encode(`data: ${options.last}\n\n`));
        clearInterval(keepalive);
        controller.close();
      } catch (failure) {
        clearInterval(keepalive);
        controller.error(failure);
      }
    },
    cancel() {
      clearInterval(keepalive);
      // Before return(): it waits for the frame being made, which waits for the turn this stops.
      options.onGone?.();
      void iterator.return?.(undefined);
    },
  });
  return new Response(body, { status: 200, headers: { ...SSE_HEADERS, ...options.headers } });
}

export const jsonResponse = (body: unknown, status = 200, headers: Readonly<Record<string, string>> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/** A run's failure in words a person can read. */
export const failureOf = (outcome: ThreadRunOutcome): { readonly code: string; readonly message: string } =>
  outcome.error ?? { code: "turn_failed", message: "The agent's turn failed." };

export const invalid = (message: string): CavemanError => new CavemanError("input_invalid", message);

export const isRecord = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The text of a message whose content is a string or parts. A part that is not text is one these agents do not read. */
export const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).filter((text) => text !== "").join("\n")
      : "";

/** Aborts with the request, or when its response's reader leaves. */
export function runSignal(request: Request): { readonly signal: AbortSignal; readonly gone: () => void } {
  const controller = new AbortController();
  if (request.signal.aborted) controller.abort();
  else request.signal.addEventListener("abort", () => controller.abort(), { once: true });
  return { signal: controller.signal, gone: () => controller.abort() };
}
