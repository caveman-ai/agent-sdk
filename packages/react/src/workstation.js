"use client";

/**
 * Headless workstation React hooks (`useThread`, `useModelSelection`,
 * `useStickyScroll`, `useQuestionHotkeys`, `useTypeToFocus`).
 *
 * Zero CSS opinions, SSR-safe, and bounded storage so any team can build a
 * snappy multi-thread coding agent workstation over `createAgentServer`.
 */

import { useCallback, useEffect, useInsertionEffect, useRef, useState } from "react";
import { createBatcher } from "./batch.js";
import {
  hydrateThreadSnapshot,
  prependThreadHistory,
  reduceThreadEvent,
  THREAD_INITIAL_STATE,
} from "./thread-reducer.js";

const scheduleFrame = (flush) => globalThis.requestAnimationFrame(flush);

function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function threadPath(api, threadId, suffix = "") {
  return `${stripTrailingSlashes(api)}/threads/${encodeURIComponent(threadId)}${suffix}`;
}

function isEditableElement(target) {
  if (!target || typeof target !== "object") return false;
  const tag = typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  if (typeof target.closest === "function" && target.closest("[contenteditable='true'], [role='dialog']")) {
    return true;
  }
  return false;
}

/**
 * Full multi-turn workstation thread hook:
 *  - Windowed snapshot hydration (`GET /threads/:id/snapshot?tail=N`)
 *  - Backward history paging (`loadOlder()`)
 *  - Live SSE stream with `Last-Event-ID` cursor resume & 50ms server-coalesced deltas
 *  - Optimistic send/steer/queue + approval, question, plan, checkpoint, rollback & fork actions
 */
export function useThread({ api, threadId, tail = 80 }) {
  if (typeof api !== "string" || api === "") {
    throw new Error("cave_react_api_required: pass the same-origin base path your app proxies");
  }
  if (typeof threadId !== "string" || threadId === "") {
    throw new Error("cave_react_thread_id_required");
  }

  const [state, setState] = useState(THREAD_INITIAL_STATE);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [connectionError, setConnectionError] = useState(null);
  const sourceRef = useRef(null);
  const scopeRef = useRef(null);
  const activeScope = () => {
    const scope = scopeRef.current;
    return scope?.api === api && scope.threadId === threadId ? scope : null;
  };
  const updateScope = (scope, update) => {
    if (scope === null || scopeRef.current !== scope) return;
    setState(prev => scopeRef.current === scope ? update(prev) : prev);
  };
  const batchRef = useRef(null);
  batchRef.current ??= createBatcher(setState, scheduleFrame);
  const batch = batchRef.current;

  // Commit the view identity before consumers run layout or passive effects.
  // No state updates or DOM access belong in this phase.
  useInsertionEffect(() => {
    const scope = { api, threadId, loadingOlder: false, hydrated: false, snapshotLoaded: false };
    scope.ready = new Promise(resolve => { scope.finishHydration = resolve; });
    scope.closed = new Promise(resolve => { scope.finishClose = resolve; });
    scopeRef.current = scope;
    return () => {
      if (scopeRef.current === scope) scopeRef.current = null;
      scope.finishHydration(false);
      scope.finishClose(false);
    };
  }, [api, threadId, tail]);

  useEffect(() => {
    let cancelled = false;
    const scope = scopeRef.current;
    scope.snapshotLoaded = false;
    setLoadingOlder(false);
    setConnectionError(null);
    batch.cancel();
    setState({ ...THREAD_INITIAL_STATE, seenSeqs: new Set(), status: "connecting" });

    let initializing = null;
    let snapshotLoaded = false;
    let newestSeq = 0;
    let finishOpening = null;
    async function hydrateAndConnect() {
      try {
        if (!snapshotLoaded) {
          const res = await fetch(threadPath(api, threadId, `/snapshot?tail=${encodeURIComponent(String(tail))}`), {
            credentials: "same-origin",
          });
          if (!res.ok) throw new Error(`snapshot_failed:${res.status}`);
          const snapshot = await res.json();
          if (cancelled) return false;
          newestSeq = typeof snapshot.newestSeq === "number" ? snapshot.newestSeq : 0;
          setState(hydrateThreadSnapshot(snapshot));
          snapshotLoaded = true;
          scope.snapshotLoaded = true;
        }
        if (typeof EventSource === "undefined") throw new Error("EventSource unavailable");
        const streamUrl = threadPath(api, threadId, `/events?after=${encodeURIComponent(String(newestSeq))}`);
        const source = new EventSource(streamUrl, { withCredentials: true });
        sourceRef.current = source;

        source.onmessage = (message) => {
          if (cancelled || sourceRef.current !== source) return;
          let parsed;
          try {
            parsed = JSON.parse(message.data);
          } catch {
            return;
          }
          if (typeof parsed?.type === "string" && !parsed.type.endsWith(".delta") && Number.isSafeInteger(parsed.seq) && parsed.seq > newestSeq) {
            newestSeq = parsed.seq;
          }
          // Keep queued projections when reconnecting: the resume cursor includes them.
          batch.push((prev) => reduceThreadEvent(prev, parsed));
        };

        return await new Promise(resolve => {
          let settled = false;
          const finish = ready => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (finishOpening === finish) finishOpening = null;
            resolve(ready);
          };
          const timer = setTimeout(() => {
            if (!cancelled && sourceRef.current === source) {
              source.close();
              sourceRef.current = null;
              scope.hydrated = false;
              setConnectionError({ code: "stream_failed", message: "Event stream connection timed out." });
            }
            finish(false);
          }, 10_000);
          finishOpening = finish;
          source.onopen = () => {
            if (cancelled || sourceRef.current !== source) return;
            scope.hydrated = true;
            setConnectionError(null);
            finish(true);
          };
          source.onerror = () => {
            if (cancelled || sourceRef.current !== source) return;
            scope.hydrated = false;
            if (source.readyState !== EventSource.CLOSED) return;
            source.close();
            sourceRef.current = null;
            setConnectionError({ code: "stream_closed", message: "Event stream closed unexpectedly." });
            finish(false);
          };
        });
      } catch (err) {
        if (cancelled) return false;
        scope.hydrated = false;
        setConnectionError({ code: snapshotLoaded ? "stream_failed" : "snapshot_failed", message: String(err) });
        return false;
      }
    }

    scope.retryInitialization = () => {
      if (initializing) return initializing;
      sourceRef.current?.close();
      sourceRef.current = null;
      const attempt = hydrateAndConnect();
      initializing = attempt;
      void attempt.then(() => { if (initializing === attempt) initializing = null; });
      return attempt;
    };
    void scope.retryInitialization().then(ready => {
      if (!cancelled) scope.finishHydration(ready);
    });

    return () => {
      cancelled = true;
      finishOpening?.(false);
      sourceRef.current?.close();
      sourceRef.current = null;
      batch.cancel();
    };
  }, [api, threadId, tail, batch]);

  const loadOlder = useCallback(async (limit = tail) => {
    const scope = activeScope();
    if (!scope?.snapshotLoaded || !state.hasMoreBefore || state.oldestSeq === null || scope.loadingOlder) return;
    scope.loadingOlder = true;
    setLoadingOlder(true);
    try {
      const url = threadPath(
        api,
        threadId,
        `/history?beforeSeq=${encodeURIComponent(String(state.oldestSeq))}&limit=${encodeURIComponent(String(limit))}`,
      );
      const res = await fetch(url, { credentials: "same-origin" });
      if (!res.ok) return;
      const page = await res.json();
      updateScope(scope, (prev) => prependThreadHistory(prev, page));
    } finally {
      scope.loadingOlder = false;
      if (scopeRef.current === scope) {
        setLoadingOlder(prev => scopeRef.current === scope ? false : prev);
      }
    }
  }, [api, threadId, tail, state.hasMoreBefore, state.oldestSeq, loadingOlder]);

  const postAction = useCallback(async (payload) => {
    const res = await fetch(threadPath(api, threadId, "/actions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`thread_action_failed:${res.status}`);
    return res.json();
  }, [api, threadId]);

  const send = useCallback(async (text, options = {}) => {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) throw new Error("cave_react_input_required");
    const scope = activeScope();
    if (!scope) throw new Error("cave_react_thread_view_changed");
    if (!scope.hydrated) {
      await scope.ready;
      if (scopeRef.current !== scope) throw new Error("cave_react_thread_view_changed");
      if (!scope.hydrated && !(await Promise.race([scope.retryInitialization(), scope.closed]))) {
        if (scopeRef.current !== scope) throw new Error("cave_react_thread_view_changed");
        throw new Error("cave_react_thread_not_ready");
      }
    }
    if (scopeRef.current !== scope) throw new Error("cave_react_thread_view_changed");
    if (!scope.hydrated) throw new Error("cave_react_thread_not_ready");
    const optimisticId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mode = options.mode ?? "follow_up";

    updateScope(scope, (prev) => ({
      ...prev,
      phase: prev.status === "running" ? prev.phase : "sending",
      messages:
        prev.status === "running"
          ? prev.messages
          : [...prev.messages, { id: optimisticId, role: "user", text: trimmed, optimistic: true }],
    }));

    try {
      const res = await fetch(threadPath(api, threadId, "/messages"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ text: trimmed, mode, ...options }),
      });
      if (!res.ok) throw new Error(`send_failed:${res.status}`);
      return await res.json();
    } catch (err) {
      // Roll back optimistic message cleanly on transport error.
      updateScope(scope, (prev) => ({
        ...prev,
        phase: "error",
        error: { code: "send_failed", message: String(err) },
        messages: prev.messages.filter((m) => m.id !== optimisticId),
      }));
      throw err;
    }
  }, [api, threadId]);

  const steer = useCallback((text, options = {}) => send(text, { ...options, mode: "steer" }), [send]);
  const interrupt = useCallback(async () => {
    setState((prev) => ({ ...prev, phase: "stopping" }));
    return postAction({ action: "interrupt" });
  }, [postAction]);
  const forceStop = useCallback(async () => postAction({ action: "force_stop" }), [postAction]);
  const approve = useCallback(async (askId, decision, message) => {
    setState((prev) => ({ ...prev, pendingApproval: null }));
    return postAction({ action: "approval", askId, decision, message });
  }, [postAction]);
  const answerQuestion = useCallback(async (askId, text, answers) => {
    setState((prev) => ({ ...prev, pendingQuestions: null }));
    return postAction({ action: "answer", askId, text, answers });
  }, [postAction]);
  const decidePlan = useCallback(
    async (planId, decision, feedback) => postAction({ action: "plan_decision", planId, decision, feedback }),
    [postAction],
  );
  const createCheckpoint = useCallback(
    async (label) => postAction({ action: "checkpoint", label }),
    [postAction],
  );
  const rollback = useCallback(
    async (checkpointId) => postAction({ action: "rollback", checkpointId }),
    [postAction],
  );
  const fork = useCallback(
    async (options = {}) => postAction({ action: "fork", ...options }),
    [postAction],
  );
  const editQueued = useCallback(
    async (inputId, text) => postAction({ action: "queue_edit", inputId, text }),
    [postAction],
  );
  const removeQueued = useCallback(
    async (inputId) => {
      setState((prev) => ({ ...prev, queue: prev.queue.filter((q) => q.inputId !== inputId) }));
      return postAction({ action: "queue_remove", inputId });
    },
    [postAction],
  );

  return {
    ...state,
    ...(connectionError ? { status: "error", phase: "error", error: connectionError } : {}),
    loadingOlder,
    loadOlder,
    send,
    steer,
    interrupt,
    forceStop,
    approve,
    answerQuestion,
    decidePlan,
    createCheckpoint,
    rollback,
    fork,
    editQueued,
    removeQueued,
  };
}

/**
 * Bounded LRU model & option persistence hook (`useModelSelection`).
 * Persists per-provider and per-thread `(model, options)` into a SINGLE bounded
 * localStorage JSON key (default max 50 threads) so storage never leaks unboundedly.
 */
export function useModelSelection({
  provider = "default",
  threadId,
  models = [],
  defaultModel,
  storageKey = "caveman_model_stickiness_v1",
  maxThreads = 50,
} = {}) {
  const readStore = () => {
    try {
      const raw = globalThis.localStorage?.getItem(storageKey);
      if (!raw) return { byProvider: {}, byThread: {}, order: [] };
      const parsed = JSON.parse(raw);
      return {
        byProvider: parsed?.byProvider ?? {},
        byThread: parsed?.byThread ?? {},
        order: Array.isArray(parsed?.order) ? parsed.order : [],
      };
    } catch {
      return { byProvider: {}, byThread: {}, order: [] };
    }
  };

  const writeStore = (next) => {
    try {
      globalThis.localStorage?.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Ignore quota/private-mode storage errors cleanly.
    }
  };

  const resolveInitial = () => {
    const store = readStore();
    const fromThread = threadId ? store.byThread[threadId] : undefined;
    const fromProvider = store.byProvider[provider];
    const fallbackModel = defaultModel ?? models[0]?.id ?? "";
    const picked = fromThread ?? fromProvider ?? { model: fallbackModel, options: {} };
    return { model: picked.model || fallbackModel, options: picked.options ?? {} };
  };

  const [selection, setSelection] = useState(resolveInitial);

  useEffect(() => {
    setSelection(resolveInitial());
  }, [provider, threadId]);

  const persist = useCallback((next) => {
    const store = readStore();
    store.byProvider[provider] = next;
    if (threadId) {
      store.byThread[threadId] = next;
      store.order = [...store.order.filter((id) => id !== threadId), threadId];
      while (store.order.length > maxThreads) {
        const oldest = store.order.shift();
        if (oldest !== undefined) delete store.byThread[oldest];
      }
    }
    writeStore(store);
  }, [provider, threadId, storageKey, maxThreads]);

  const setModel = useCallback((model) => {
    setSelection((prev) => {
      const next = { ...prev, model };
      persist(next);
      return next;
    });
  }, [persist]);

  const setOption = useCallback((key, value) => {
    setSelection((prev) => {
      const next = { ...prev, options: { ...prev.options, [key]: value } };
      persist(next);
      return next;
    });
  }, [persist]);

  const activeDescriptor = models.find((m) => m.id === selection.model) ?? null;

  return {
    model: selection.model,
    options: selection.options,
    descriptor: activeDescriptor,
    setModel,
    setOption,
  };
}

/**
 * Direct bottom-pinning scroll hook without rAF bounce lag.
 * Auto-pauses when the user scrolls up and resumes when they return near the bottom.
 */
export function useStickyScroll(dependency, { thresholdPx = 48 } = {}) {
  const containerRef = useRef(null);
  const pinnedRef = useRef(true);
  const [isPinned, setIsPinned] = useState(true);

  const scrollToBottom = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setIsPinned(true);
    el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      const pinned = distance <= thresholdPx;
      if (pinned !== pinnedRef.current) {
        pinnedRef.current = pinned;
        setIsPinned(pinned);
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [thresholdPx]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [dependency]);

  return { containerRef, isPinned, scrollToBottom };
}

/**
 * Keyboard shortcut hook for pending structured questions (`1`–`9` selection + optional auto-advance).
 * Strictly ignores keystrokes while focus is in an input, textarea, select, contentEditable, or dialog,
 * or when modifier keys are held.
 */
export function useQuestionHotkeys({ active, optionCount, onSelect, onSubmit, autoAdvanceMs = 0 }) {
  useEffect(() => {
    if (!active || optionCount <= 0 || typeof globalThis.window === "undefined") return undefined;
    let timer = null;
    const onKeyDown = (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableElement(event.target)) return;
      const num = Number.parseInt(event.key, 10);
      if (!Number.isInteger(num) || num < 1 || num > Math.min(9, optionCount)) return;
      event.preventDefault();
      onSelect?.(num - 1);
      if (onSubmit && autoAdvanceMs >= 0) {
        if (timer) clearTimeout(timer);
        if (autoAdvanceMs === 0) onSubmit(num - 1);
        else timer = setTimeout(() => onSubmit(num - 1), autoAdvanceMs);
      }
    };
    globalThis.window.addEventListener("keydown", onKeyDown);
    return () => {
      if (timer) clearTimeout(timer);
      globalThis.window.removeEventListener("keydown", onKeyDown);
    };
  }, [active, optionCount, onSelect, onSubmit, autoAdvanceMs]);
}

/**
 * Global printable-key capture that focuses the composer automatically when no other
 * input/textarea/modal holds focus.
 */
export function useTypeToFocus({ targetRef, enabled = true }) {
  useEffect(() => {
    if (!enabled || typeof globalThis.window === "undefined") return undefined;
    const onKeyDown = (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.length !== 1) return;
      if (isEditableElement(event.target)) return;
      const target = targetRef?.current;
      if (target && typeof target.focus === "function") {
        target.focus();
      }
    };
    globalThis.window.addEventListener("keydown", onKeyDown);
    return () => globalThis.window.removeEventListener("keydown", onKeyDown);
  }, [targetRef, enabled]);
}
