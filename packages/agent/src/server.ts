/**
 * Zero-dependency Web-Standard & Node HTTP workstation server (`createAgentServer`)
 * for `ThreadRuntime`:
 *  - Windowed snapshot hydration (`GET /threads/:id/snapshot?tail=80`)
 *  - Backward history paging (`GET /threads/:id/history?beforeSeq=N&limit=80`)
 *  - Coalesced SSE streaming (`GET /threads/:id/events`) with `Last-Event-ID` resume
 *  - Turn messages, steering, queueing, approvals, questions, plans, checkpoints, rollback & fork
 *  - Optional constant-time bearer auth (fail-closed when configured)
 *  - Optional per-caller ownership: a thread belongs to whoever `authenticate` said started it
 *  - Wire protocols (`@caveman-ai/agent/protocols`) mounted beside these routes, on the same threads
 */
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { jsonResponse, stripTrailingSlashes, type AgentProtocol, type ProtocolHost } from "./protocols/protocol.ts";
import { isAnswers, type ThreadRuntime } from "./thread-runtime.ts";
import { assertSafeThreadId, unlessThreadExists, type ThreadRecord } from "./thread-store.ts";
import { CavemanError, isEphemeralEvent, type InteractionMode } from "./types.ts";

/** Who a request is from. */
export interface Caller {
  /** Threads belong to the owner that started them: anyone else's do not exist to this caller. */
  readonly owner: string;
}

export interface AgentServerOptions {
  readonly runtime: ThreadRuntime;
  /** Protocols to serve the agent over, e.g. `[agUi(), aiSdk()]`. None by default. */
  readonly protocols?: ReadonlyArray<AgentProtocol>;
  /**
   * Says who a request is from, or null to refuse it. Set it wherever more than one person reaches the server: a
   * thread's id comes from the client, so without it any caller can read and continue any thread.
   */
  readonly authenticate?: (request: Request) => Caller | null | Promise<Caller | null>;
  /**
   * Web origins whose pages may call the server from somewhere else, e.g. `["https://app.example.com"]`. They sign in
   * with a header: cookies are not accepted across origins. None by default.
   */
  readonly allowedOrigins?: ReadonlyArray<string>;
  /** Optional base path prefix stripped before routing (e.g. `"/api/agent"`). */
  readonly basePath?: string;
  /** Optional non-empty bearer token. When set, every request must send `Authorization: Bearer <token>`. */
  readonly authToken?: string;
  /** Live delta coalescing window in ms for SSE streams (default `50`). */
  readonly coalesceMs?: number;
  /** SSE keepalive comment interval in ms (default `15000`). */
  readonly keepaliveMs?: number;
  /** Maximum JSON request body size in bytes (default 8 MiB: chat clients post their whole conversation). */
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

const STATUS_OF: Readonly<Record<string, number>> = {
  input_invalid: 400,
  thread_not_found: 404,
  thread_exists: 409,
  thread_busy: 409,
  asks_open: 409,
  ask_not_open: 409,
  payload_too_large: 413,
  unsupported: 501,
};

function errorResponse(err: unknown): Response {
  if (err instanceof CavemanError) {
    return json({ error: { code: err.code, message: err.message } }, STATUS_OF[err.code] ?? 500);
  }
  return json({ error: { code: "internal_error", message: "Internal server error." } }, 500);
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function checkAuth(request: Request, authToken: string | undefined): boolean {
  if (authToken === undefined) return true;
  if (authToken.length === 0) return false;
  const value = request.headers.get("authorization") ?? "";
  return value.startsWith("Bearer ") && constantTimeEquals(value.slice(7), authToken);
}

async function readText(request: Request, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new CavemanError("payload_too_large", "Request body exceeds limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(request: Request, maxBytes: number): Promise<Record<string, any>> {
  const text = await readText(request, maxBytes);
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
  const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? 8 * 1_048_576);

  /** The caller, `undefined` when no one asks who they are, or null when they are refused. */
  const callerOf = async (request: Request): Promise<Caller | undefined | null> => {
    if (!checkAuth(request, authToken)) return null;
    return options.authenticate === undefined ? undefined : await options.authenticate(request);
  };
  const ownedBy = (caller: Caller | undefined, thread: ThreadRecord | undefined): boolean =>
    thread !== undefined && (caller === undefined || thread.metadata?.owner === caller.owner);
  const notFound = (threadId: string) => new CavemanError("thread_not_found", `Thread not found: ${threadId}`);

  const hostFor = (request: Request, caller: Caller | undefined): ProtocolHost => {
    const owns = async (threadId: string) => {
      assertSafeThreadId(threadId);
      return ownedBy(caller, await runtime.getThread(threadId));
    };
    const assertOwned = async (threadId: string) => {
      if (!(await owns(threadId))) throw notFound(threadId);
    };
    return {
      runtime,
      owns,
      assertOwned,
      allowsOrigin: (origin) => origins.has(origin),
      json: () => readJsonBody(request, maxBodyBytes),
      run: async (threadId, input) => {
        if (!(await owns(threadId))) {
          // Someone else's thread and one just taken by someone else read the same: not theirs.
          if (await runtime.getThread(threadId)) throw notFound(threadId);
          await runtime.createThread({ id: threadId, ...(caller === undefined ? {} : { metadata: { owner: caller.owner } }) }).catch(unlessThreadExists);
          await assertOwned(threadId);
        }
        return runtime.run(threadId, input);
      },
    };
  };

  const origins = new Set(options.allowedOrigins ?? []);
  const discovery = new Map((options.protocols ?? []).flatMap((protocol) => Object.entries(protocol.discovery ?? {})));

  const pathOf = (url: URL): string => {
    const path = basePath && url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : url.pathname;
    return stripTrailingSlashes(path) || "/";
  };

  /** Lets the page that asked read the answer, when its origin is an allowed one. */
  const readable = (request: Request, response: Response): Response => {
    if (origins.size === 0) return response;
    const headers = new Headers(response.headers);
    headers.append("vary", "origin");
    const origin = request.headers.get("origin");
    if (origin !== null && origins.has(origin)) {
      headers.set("access-control-allow-origin", origin);
      headers.set("access-control-expose-headers", "*");
    }
    return new Response(response.body, { status: response.status, headers });
  };

  /**
   * Who a request is from, or its answer when that is known before its body is read: whether a page may ask at all
   * (browsers ask that without credentials), a public document, or a refusal.
   */
  const screen = async (request: Request): Promise<Response | Caller | undefined> => {
    if (request.method === "OPTIONS" && origins.has(request.headers.get("origin") ?? "") && request.headers.has("access-control-request-method")) {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-methods": "GET, POST, DELETE",
          "access-control-allow-headers": request.headers.get("access-control-request-headers") ?? "",
          "access-control-max-age": "600",
        },
      });
    }
    const document = request.method === "GET" ? discovery.get(pathOf(new URL(request.url))) : undefined;
    if (document !== undefined) return jsonResponse(document, 200, { "cache-control": "public, max-age=300" });
    const caller = await callerOf(request);
    return caller === null ? json({ error: { code: "unauthorized", message: "Missing or invalid credentials." } }, 401) : caller;
  };

  const handleFetch = async (request: Request): Promise<Response> => {
    const screened = await screen(request);
    return readable(request, screened instanceof Response ? screened : await handleFor(request, screened));
  };

  const handleFor = async (request: Request, caller: Caller | undefined): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = pathOf(url);
    const method = request.method.toUpperCase();

    try {
      for (const protocol of options.protocols ?? []) {
        const answer = await protocol.handle({ request, path: pathname, host: hostFor(request, caller) });
        if (answer !== undefined) return answer;
      }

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
        const threads = (await runtime.listThreads()).filter((thread) => ownedBy(caller, thread));
        return json({ threads });
      }

      // POST /threads
      if (method === "POST" && pathname === "/threads") {
        const body = await readJsonBody(request, maxBodyBytes);
        const thread = await runtime.createThread({
          ...(typeof body.id === "string" ? { id: body.id } : {}),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.model === "string" ? { model: body.model } : {}),
          ...(body.interactionMode === "plan" || body.interactionMode === "default"
            ? { interactionMode: body.interactionMode as InteractionMode }
            : {}),
          ...(caller !== undefined || (typeof body.metadata === "object" && body.metadata !== null)
            ? { metadata: { ...body.metadata, ...(caller === undefined ? {} : { owner: caller.owner }) } }
            : {}),
        });
        if (!ownedBy(caller, thread)) throw notFound(thread.id);
        return json({ thread }, 201);
      }

      // /threads/:id[/:sub]
      const match = /^\/threads\/([^/]+)(?:\/([^/]+))?$/u.exec(pathname);
      if (!match) {
        return json({ error: { code: "not_found", message: `Unknown route: ${method} ${pathname}` } }, 404);
      }

      const threadId = decodeURIComponent(match[1]!);
      assertSafeThreadId(threadId);
      if (caller !== undefined && !ownedBy(caller, await runtime.getThread(threadId))) throw notFound(threadId);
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
        const body = await readJsonBody(request, maxBodyBytes);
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
        const body = await readJsonBody(request, maxBodyBytes);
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
            const answers = body.answers ?? undefined;
            if (answers !== undefined && !isAnswers(answers)) throw new CavemanError("input_invalid", "answers takes a string or a list of strings by question id.");
            const ok = runtime.answerQuestion(threadId, String(body.askId ?? ""), {
              text: typeof body.text === "string" ? body.text : "",
              ...(answers === undefined ? {} : { answers }),
            });
            return json({ ok }, ok ? 200 : 404);
          }
          case "tool_result": {
            const ok = runtime.reply(threadId, {
              type: "user.tool_result",
              ask_id: String(body.askId ?? ""),
              content: typeof body.content === "string" ? body.content : JSON.stringify(body.content ?? ""),
              is_error: body.isError === true,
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
    // The response's close is the reader leaving; the request's comes as soon as its body has been read.
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });

    let asked: Request | undefined;
    /** Answers with one of the server's own short replies. */
    const answer = async (response: Response): Promise<void> => {
      const said = asked === undefined ? response : readable(asked, response);
      res.writeHead(said.status, Object.fromEntries(said.headers));
      res.end(await said.text());
    };

    void (async () => {
      try {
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
        // Authenticate BEFORE reading or buffering any request body bytes.
        asked = new Request(url, { method, headers });
        const screened = await screen(asked);
        if (screened instanceof Response) {
          await answer(screened);
          req.resume();
          return;
        }
        const hasBody = method !== "GET" && method !== "HEAD";
        let body: Buffer | undefined;
        if (hasBody) {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          for await (const chunk of req) {
            const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
            totalBytes += buf.byteLength;
            if (totalBytes > maxBodyBytes) {
              await answer(errorResponse(new CavemanError("payload_too_large", "Request body exceeds limit.")));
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
        const response = readable(request, await handleFor(request, screened));
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        if (!response.body) {
          res.end();
          return;
        }
        const reader = response.body.getReader();
        controller.signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), { once: true });
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (res.writableEnded) break;
          res.write(value);
        }
        res.end();
      } catch (failure) {
        if (res.headersSent) res.end();
        else await answer(errorResponse(failure));
      }
    })();
  };

  return { fetch: handleFetch, nodeHandler };
}
