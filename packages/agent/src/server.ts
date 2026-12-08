/**
 * Zero-dependency Web-Standard & Node HTTP workstation server (`createAgentServer`)
 * for `ThreadRuntime`:
 *  - Windowed snapshot hydration (`GET /threads/:id/snapshot?tail=80`)
 *  - Backward history paging (`GET /threads/:id/history?beforeSeq=N&limit=80`)
 *  - Coalesced SSE streaming (`GET /threads/:id/events`) with `Last-Event-ID` resume
 *  - Turn messages, steering, queueing, approvals, questions, plans, checkpoints, rollback & fork
 *  - Optional constant-time bearer auth (fail-closed when configured)
 */
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ThreadRuntime } from "./thread-runtime.ts";
import { assertSafeThreadId } from "./thread-store.ts";
import { CavemanError, isEphemeralEvent, type InteractionMode } from "./types.ts";

export interface AgentServerOptions {
  readonly runtime: ThreadRuntime;
  /** Optional base path prefix stripped before routing (e.g. `"/api/agent"`). */
  readonly basePath?: string;
  /** Optional non-empty bearer token. When set, every request must send `Authorization: Bearer <token>`. */
  readonly authToken?: string;
  /** Live delta coalescing window in ms for SSE streams (default `50`). */
  readonly coalesceMs?: number;
  /** SSE keepalive comment interval in ms (default `15000`). */
  readonly keepaliveMs?: number;
  /** Maximum JSON request body size in bytes for `nodeHandler` (default `1048576` = 1 MiB). */
  readonly maxBodyBytes?: number;
}

export interface AgentServer {
  /** Web-Standard Fetch handler (compatible with Next.js Route Handlers, Hono, Bun, Deno, Workers). */
  fetch(request: Request): Promise<Response>;
  /** Node `http.createServer` request listener adapter. */
  nodeHandler(req: IncomingMessage, res: ServerResponse): void;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function errorResponse(err: unknown): Response {
  if (err instanceof CavemanError) {
    const status =
      err.code === "thread_not_found"
        ? 404
        : err.code === "input_invalid"
          ? 400
          : err.code === "unsupported"
            ? 501
            : 500;
    return json({ error: { code: err.code, message: err.message } }, status);
  }
  return json({ error: { code: "internal_error", message: "Internal server error." } }, 500);
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function checkAuthHeader(header: string | undefined, authToken: string | undefined): boolean {
  if (authToken === undefined) return true;
  if (authToken.length === 0) return false;
  const value = header ?? "";
  if (!value.startsWith("Bearer ")) return false;
  return constantTimeEquals(value.slice(7), authToken);
}

function checkAuth(request: Request, authToken: string | undefined): boolean {
  return checkAuthHeader(request.headers.get("authorization") ?? undefined, authToken);
}

async function readJsonBody(request: Request): Promise<Record<string, any>> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new CavemanError("input_invalid", "Request body must be a JSON object.");
    }
    return parsed as Record<string, any>;
  } catch (err) {
    if (err instanceof CavemanError) throw err;
    throw new CavemanError("input_invalid", "Malformed JSON request body.");
  }
}

export function createAgentServer(options: AgentServerOptions): AgentServer {
  const { runtime, authToken } = options;
  if (authToken !== undefined && authToken.trim().length === 0) {
    throw new CavemanError("input_invalid", "authToken must be a non-empty string when provided.");
  }
  const basePath = stripTrailingSlashes(options.basePath ?? "");
  const coalesceMs = Math.max(0, options.coalesceMs ?? 50);
  const keepaliveMs = Math.max(1000, options.keepaliveMs ?? 15_000);
  const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? 1_048_576);

  const handleFetch = async (request: Request): Promise<Response> => {
    if (!checkAuth(request, authToken)) {
      return json({ error: { code: "unauthorized", message: "Missing or invalid bearer token." } }, 401);
    }

    const url = new URL(request.url);
    let pathname = url.pathname;
    if (basePath && pathname.startsWith(basePath)) {
      pathname = pathname.slice(basePath.length) || "/";
    }
    pathname = stripTrailingSlashes(pathname) || "/";
    const method = request.method.toUpperCase();

    try {
      // GET /capabilities
      if (method === "GET" && pathname === "/capabilities") {
        return json({
          backend: runtime.backend.name,
          capabilities: runtime.capabilities,
          models: runtime.models,
        });
      }

      // GET /threads
      if (method === "GET" && pathname === "/threads") {
        const threads = await runtime.listThreads();
        return json({ threads });
      }

      // POST /threads
      if (method === "POST" && pathname === "/threads") {
        const body = await readJsonBody(request);
        const thread = await runtime.createThread({
          ...(typeof body.id === "string" ? { id: body.id } : {}),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.model === "string" ? { model: body.model } : {}),
          ...(body.interactionMode === "plan" || body.interactionMode === "default"
            ? { interactionMode: body.interactionMode as InteractionMode }
            : {}),
          ...(typeof body.metadata === "object" && body.metadata !== null ? { metadata: body.metadata } : {}),
        });
        return json({ thread }, 201);
      }

      // /threads/:id[/:sub]
      const match = /^\/threads\/([^/]+)(?:\/([^/]+))?$/u.exec(pathname);
      if (!match) {
        return json({ error: { code: "not_found", message: `Unknown route: ${method} ${pathname}` } }, 404);
      }

      const threadId = decodeURIComponent(match[1]!);
      assertSafeThreadId(threadId);
      const sub = match[2];

      if (!sub) {
        if (method === "GET") {
          const thread = await runtime.getThread(threadId);
          if (!thread) return json({ error: { code: "thread_not_found", message: `Thread not found: ${threadId}` } }, 404);
          return json({ thread, queue: runtime.getQueue(threadId) });
        }
        if (method === "DELETE") {
          await runtime.deleteThread(threadId);
          return json({ ok: true });
        }
        return json({ error: { code: "method_not_allowed", message: `${method} not allowed` } }, 405);
      }

      // GET /threads/:id/snapshot?tail=80
      if (sub === "snapshot" && method === "GET") {
        const tailParam = url.searchParams.get("tail");
        const tail = tailParam ? Number.parseInt(tailParam, 10) : undefined;
        const snapshot = await runtime.getSnapshotWindow(
          threadId,
          Number.isFinite(tail) ? { tail } : undefined,
        );
        if (!snapshot) return json({ error: { code: "thread_not_found", message: `Thread not found: ${threadId}` } }, 404);
        return json({
          ...snapshot,
          queue: runtime.getQueue(threadId),
          capabilities: runtime.capabilities,
        });
      }

      // GET /threads/:id/history?beforeSeq=N&limit=80
      if (sub === "history" && method === "GET") {
        const beforeSeqRaw = url.searchParams.get("beforeSeq");
        const beforeSeq = beforeSeqRaw ? Number.parseInt(beforeSeqRaw, 10) : Number.NaN;
        if (!Number.isFinite(beforeSeq)) {
          return json({ error: { code: "input_invalid", message: "beforeSeq query parameter is required." } }, 400);
        }
        const limitRaw = url.searchParams.get("limit");
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
        const page = await runtime.getHistoryPage(threadId, {
          beforeSeq,
          ...(Number.isFinite(limit) ? { limit } : {}),
        });
        return json(page);
      }

      // GET /threads/:id/events (SSE with Last-Event-ID resume + coalesced deltas)
      if (sub === "events" && method === "GET") {
        const thread = await runtime.getThread(threadId);
        if (!thread) return json({ error: { code: "thread_not_found", message: `Thread not found: ${threadId}` } }, 404);

        const afterParam = request.headers.get("last-event-id") ?? url.searchParams.get("after");
        const parsedAfter = afterParam ? Number.parseInt(afterParam, 10) : Number.NaN;
        const encoder = new TextEncoder();

        let unsubscribe: (() => void) | null = null;
        let keepalive: ReturnType<typeof setInterval> | null = null;
        let closed = false;
        let onAbort: (() => void) | null = null;
        const buffered: Array<{ seq: number; type: string; created_at: string; data: unknown }> = [];
        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (keepalive) clearInterval(keepalive);
          if (onAbort) request.signal.removeEventListener("abort", onAbort);
          unsubscribe?.();
          unsubscribe = null;
          buffered.length = 0;
        };

        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            onAbort = () => {
              cleanup();
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            };
            request.signal.addEventListener("abort", onAbort, { once: true });
            if (request.signal.aborted) {
              onAbort();
              return;
            }
            const writeEvent = (ev: { seq: number; type: string; created_at: string; data: unknown }) => {
              if (closed) return;
              try {
                const idLine = !isEphemeralEvent(ev) && ev.seq > 0 ? `id: ${ev.seq}\n` : "";
                controller.enqueue(encoder.encode(`${idLine}data: ${JSON.stringify(ev)}\n\n`));
              } catch {
                // Stream closed by client.
              }
            };

            // Subscribe before replay so no live events are missed between replay and live stream.
            try {
              let replaying = true;
              unsubscribe = runtime.subscribe(
                threadId,
                (ev) => {
                  if (replaying) buffered.push(ev);
                  else writeEvent(ev);
                },
                { coalesceMs },
              );

              let maxReplayedSeq = Number.isFinite(parsedAfter) ? parsedAfter : 0;
              if (Number.isFinite(parsedAfter)) {
                const missed = await runtime.getEventsAfter(threadId, parsedAfter);
                if (closed) return;
                for (const ev of missed) {
                  writeEvent(ev);
                  if (ev.seq > maxReplayedSeq) maxReplayedSeq = ev.seq;
                }
              }
              replaying = false;
              for (const ev of buffered) {
                if (!isEphemeralEvent(ev) && ev.seq <= maxReplayedSeq) continue;
                writeEvent(ev);
              }
              buffered.length = 0;

              // Flush headers for idle streams without adding an event or advancing the cursor.
              controller.enqueue(encoder.encode(": connected\n\n"));

              keepalive = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(": keepalive\n\n"));
                } catch {
                  // Ignore write to closed stream.
                }
              }, keepaliveMs);
              if (typeof (keepalive as { unref?: () => void }).unref === "function") {
                (keepalive as { unref: () => void }).unref();
              }
            } catch (error) {
              if (closed) return;
              cleanup();
              throw error;
            }
          },
          cancel() {
            cleanup();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
          },
        });
      }

      // POST /threads/:id/messages
      if (sub === "messages" && method === "POST") {
        const body = await readJsonBody(request);
        if (typeof body.text !== "string" || !body.text.trim()) {
          return json({ error: { code: "input_invalid", message: "text is required." } }, 400);
        }
        const receipt = await runtime.send(threadId, body.text, {
          ...(body.mode === "steer" || body.mode === "follow_up" ? { mode: body.mode } : {}),
          ...(typeof body.model === "string" ? { model: body.model } : {}),
          ...(body.interactionMode === "plan" || body.interactionMode === "default"
            ? { interactionMode: body.interactionMode as InteractionMode }
            : {}),
          ...(typeof body.developerContext === "string" ? { developerContext: body.developerContext } : {}),
          ...(typeof body.systemContext === "string" ? { systemContext: body.systemContext } : {}),
        });
        return json(receipt, 202);
      }

      // POST /threads/:id/actions
      if (sub === "actions" && method === "POST") {
        const body = await readJsonBody(request);
        switch (body.action) {
          case "approval": {
            const ok = runtime.resolveApproval(
              threadId,
              String(body.askId ?? ""),
              body.decision === "allow" ? "allow" : "deny",
              typeof body.message === "string" ? body.message : undefined,
            );
            return json({ ok }, ok ? 200 : 404);
          }
          case "answer": {
            const ok = runtime.answerQuestion(threadId, String(body.askId ?? ""), {
              text: typeof body.text === "string" ? body.text : "",
              ...(typeof body.answers === "object" && body.answers !== null ? { answers: body.answers } : {}),
            });
            return json({ ok }, ok ? 200 : 404);
          }
          case "plan_decision": {
            const decision =
              body.decision === "approve" || body.decision === "revise" || body.decision === "reject"
                ? body.decision
                : "revise";
            const ok = await runtime.decidePlan(
              threadId,
              String(body.planId ?? ""),
              decision,
              typeof body.feedback === "string" ? body.feedback : undefined,
            );
            return json({ ok }, ok ? 200 : 404);
          }
          case "interrupt":
            await runtime.interrupt(threadId);
            return json({ ok: true });
          case "force_stop":
            await runtime.forceStop(threadId);
            return json({ ok: true });
          case "checkpoint": {
            const checkpoint = await runtime.createCheckpoint(
              threadId,
              typeof body.label === "string" ? body.label : undefined,
            );
            return json({ checkpoint });
          }
          case "rollback":
            await runtime.rollback(threadId, String(body.checkpointId ?? ""));
            return json({ ok: true });
          case "fork": {
            const thread = await runtime.fork(threadId, {
              ...(typeof body.id === "string" ? { id: body.id } : {}),
              ...(typeof body.upToSeq === "number" ? { upToSeq: body.upToSeq } : {}),
              ...(typeof body.title === "string" ? { title: body.title } : {}),
            });
            return json({ thread }, 201);
          }
          case "queue_edit": {
            const ok = runtime.editQueued(threadId, String(body.inputId ?? ""), String(body.text ?? ""));
            return json({ ok }, ok ? 200 : 404);
          }
          case "queue_remove": {
            const ok = runtime.removeQueued(threadId, String(body.inputId ?? ""));
            return json({ ok }, ok ? 200 : 404);
          }
          default:
            return json({ error: { code: "input_invalid", message: `Unknown action: ${String(body.action)}` } }, 400);
        }
      }

      return json({ error: { code: "not_found", message: `Unknown route: ${method} ${pathname}` } }, 404);
    } catch (err) {
      return errorResponse(err);
    }
  };

  const nodeHandler = (req: IncomingMessage, res: ServerResponse): void => {
    const controller = new AbortController();
    req.once("close", () => controller.abort());

    void (async () => {
      try {
        // Authenticate BEFORE reading or buffering any request body bytes.
        const rawAuth = Array.isArray(req.headers.authorization)
          ? req.headers.authorization[0]
          : req.headers.authorization;
        if (!checkAuthHeader(rawAuth, authToken)) {
          res.statusCode = 401;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ error: { code: "unauthorized", message: "Missing or invalid bearer token." } }));
          req.resume();
          return;
        }

        const host = req.headers.host ?? "localhost";
        const url = `http://${host}${req.url ?? "/"}`;
        const headers = new Headers();
        for (const [key, val] of Object.entries(req.headers)) {
          if (val === undefined) continue;
          if (Array.isArray(val)) {
            for (const item of val) headers.append(key, item);
          } else {
            headers.set(key, val);
          }
        }
        const method = req.method ?? "GET";
        const hasBody = method !== "GET" && method !== "HEAD";
        let body: Buffer | undefined;
        if (hasBody) {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          for await (const chunk of req) {
            const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
            totalBytes += buf.byteLength;
            if (totalBytes > maxBodyBytes) {
              res.statusCode = 413;
              res.setHeader("content-type", "application/json; charset=utf-8");
              res.end(JSON.stringify({ error: { code: "payload_too_large", message: "Request body exceeds limit." } }));
              req.destroy();
              return;
            }
            chunks.push(buf);
          }
          body = Buffer.concat(chunks);
        }
        const request = new Request(url, {
          method,
          headers,
          signal: controller.signal,
          ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
        });
        const response = await handleFetch(request);
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        if (!response.body) {
          res.end();
          return;
        }
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (res.writableEnded) break;
          res.write(value);
        }
        res.end();
      } catch {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ error: { code: "internal_error", message: "Internal server error." } }));
        } else {
          res.end();
        }
      }
    })();
  };

  return { fetch: handleFetch, nodeHandler };
}
