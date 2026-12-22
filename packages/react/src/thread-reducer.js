/**
 * Pure, framework-agnostic state reducer for multi-turn workstation threads.
 *
 * All UI projections (messages, streaming drafts, workGroups with live tool output,
 * pending approvals/questions/plans, live task checklist, queue, checkpoints, phase)
 * are derived strictly by folding immutable protocol events + snapshot windows.
 */

export const THREAD_INITIAL_STATE = Object.freeze({
  thread: null,
  capabilities: null,
  status: "connecting",
  phase: "idle",
  hasMoreBefore: false,
  /** The conversation was edited: nothing from before its first message here belongs to it. */
  historyReplaced: false,
  oldestSeq: null,
  newestSeq: null,
  messages: [],
  streamingText: "",
  streamingThinking: "",
  streamingToolArgs: {},
  uiBlocks: [],
  workGroups: [],
  /** Every approval and question that waits on an answer; the pending ones are the last of each. */
  openAsks: [],
  pendingApproval: null,
  pendingQuestions: null,
  proposedPlan: null,
  tasks: { explanation: undefined, steps: [], done: 0, total: 0 },
  subagents: [],
  checkpoints: [],
  queue: [],
  usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_usd: 0 },
  error: null,
  seenSeqs: new Set(),
});

function computePhase(state) {
  if (state.phase === "stopping" || state.phase === "stuck_stopping") return state.phase;
  if (state.pendingApproval) return "awaiting_approval";
  if (state.pendingQuestions) return "awaiting_input";
  if (state.proposedPlan && state.proposedPlan.status === "pending") return "awaiting_plan";
  if (state.error && state.status === "error") return "error";
  if (state.status === "running") return "working";
  return "idle";
}

function summarizeTasks(steps, explanation) {
  const list = Array.isArray(steps) ? steps : [];
  const done = list.filter((s) => s?.status === "completed").length;
  return { explanation, steps: list, done, total: list.length };
}

/** Fold one durable SessionEvent or EphemeralDeltaEvent into immutable ThreadViewState. */
function withAsks(state, openAsks) {
  const last = (kind) => openAsks.findLast((ask) => ask.kind === kind) ?? null;
  const next = { ...state, openAsks, pendingApproval: last("approval"), pendingQuestions: last("question") };
  next.phase = computePhase(next);
  return next;
}

/** An ask has its answer: the next one that waits, if any, is pending. Pure. */
export function closeAsk(state, askId) {
  return withAsks(state, state.openAsks.filter((ask) => ask.ask_id !== askId));
}

export function reduceThreadEvent(prev, event) {
  if (!event || typeof event.type !== "string") return prev;

  const isDelta = event.type.endsWith(".delta");
  const seq = typeof event.seq === "number" ? event.seq : null;

  // Deduplicate durable events by seq (never drop negative ephemeral delta seqs).
  if (!isDelta && seq !== null && seq > 0 && prev.seenSeqs.has(seq)) {
    return prev;
  }

  let seenSeqs = prev.seenSeqs;
  let oldestSeq = prev.oldestSeq;
  let newestSeq = prev.newestSeq;
  if (!isDelta && seq !== null && seq > 0) {
    seenSeqs = new Set(prev.seenSeqs);
    seenSeqs.add(seq);
    oldestSeq = oldestSeq === null ? seq : Math.min(oldestSeq, seq);
    newestSeq = newestSeq === null ? seq : Math.max(newestSeq, seq);
  }

  const base = { ...prev, seenSeqs, oldestSeq, newestSeq };
  const data = event.data ?? {};

  switch (event.type) {
    case "user.message": {
      const inputId = data.input_id;
      // Reconcile optimistic echo with the durable user.message without duplicating it.
      const existingIdx = base.messages.findIndex(
        (m) =>
          m.role === "user" &&
          ((inputId && m.inputId === inputId) || (m.optimistic && m.text === data.text)),
      );
      const nextMsg = {
        id: inputId ?? `u_${seq ?? Date.now()}`,
        role: "user",
        text: String(data.text ?? ""),
        createdAt: event.created_at,
        optimistic: false,
        ...(inputId ? { inputId } : {}),
      };
      const messages =
        existingIdx >= 0
          ? base.messages.map((m, idx) => (idx === existingIdx ? nextMsg : m))
          : [...base.messages, nextMsg];
      const queue = inputId ? base.queue.filter((q) => q.inputId !== inputId) : base.queue;
      return { ...base, messages, queue };
    }

    case "thread.history_replaced": {
      const list = Array.isArray(data.messages) ? data.messages : [];
      return {
        ...base,
        historyReplaced: true,
        hasMoreBefore: false,
        messages: list.map((m, idx) => ({
          id: `h_${seq ?? 0}_${idx}`,
          role: m?.role === "assistant" ? "assistant" : "user",
          text: String(m?.text ?? ""),
          createdAt: event.created_at,
          optimistic: false,
        })),
        workGroups: [],
        uiBlocks: [],
        streamingText: "",
        streamingThinking: "",
        streamingToolArgs: {},
      };
    }

    case "turn.queued": {
      const inputId = String(data.input_id ?? "");
      if (!inputId || base.queue.some((q) => q.inputId === inputId)) return base;
      return {
        ...base,
        queue: [
          ...base.queue,
          {
            inputId,
            text: String(data.text ?? ""),
            mode: data.mode === "steer" ? "steer" : "follow_up",
            createdAt: event.created_at,
          },
        ],
      };
    }

    case "turn.started": {
      const queue = data.input_id ? base.queue.filter((q) => q.inputId !== data.input_id) : base.queue;
      return {
        ...base,
        status: "running",
        phase: "working",
        streamingText: "",
        streamingThinking: "",
        streamingToolArgs: {},
        error: null,
        queue,
      };
    }

    case "turn.terminal": {
      const uiBlocks = base.uiBlocks.some((b) => b.streaming)
        ? base.uiBlocks.map((b) => (b.streaming ? { ...b, streaming: false } : b))
        : base.uiBlocks;
      const next = {
        ...base,
        status: "idle",
        streamingText: "",
        streamingThinking: "",
        streamingToolArgs: {},
        uiBlocks,
        openAsks: [],
        pendingApproval: null,
        pendingQuestions: null,
        usage: data.usage ?? base.usage,
      };
      next.phase = computePhase({ ...next, phase: "idle" });
      return next;
    }

    case "session.status": {
      const status = data.status === "running" || data.status === "starting" ? "running" : "idle";
      const next = { ...base, status };
      next.phase = computePhase({ ...next, phase: status === "running" ? "working" : "idle" });
      return next;
    }

    case "agent.message.delta": {
      return {
        ...base,
        status: "running",
        phase: "working",
        streamingText: base.streamingText + String(data.delta ?? ""),
      };
    }

    case "agent.thinking.delta": {
      return {
        ...base,
        status: "running",
        phase: "working",
        streamingThinking: base.streamingThinking + String(data.delta ?? ""),
      };
    }

    case "agent.thinking": {
      return { ...base, streamingThinking: String(data.text ?? "") };
    }

    case "agent.message": {
      const nextMsg = {
        id: `a_${seq ?? Date.now()}`,
        role: "assistant",
        text: String(data.text ?? ""),
        thinking: base.streamingThinking || undefined,
        createdAt: event.created_at,
        turnId: data.turn_id,
      };
      const uiBlocks = base.uiBlocks.some(
        (b) => b.streaming && (data.turn_id === undefined || b.turnId === data.turn_id),
      )
        ? base.uiBlocks.map((b) =>
            b.streaming && (data.turn_id === undefined || b.turnId === data.turn_id)
              ? { ...b, streaming: false }
              : b,
          )
        : base.uiBlocks;
      return {
        ...base,
        messages: [...base.messages, nextMsg],
        uiBlocks,
        streamingText: "",
        streamingThinking: "",
      };
    }

    case "agent.ui.block.delta":
    case "agent.ui.block": {
      const id = String(data.id ?? "");
      if (!id || typeof data.component !== "string") return base;
      const turnId = data.turn_id;
      const nextBlock = {
        id,
        component: data.component,
        props: data.props && typeof data.props === "object" ? data.props : {},
        streaming: event.type === "agent.ui.block.delta" ? data.streaming !== false : false,
        fallback_markdown: String(data.fallback_markdown ?? ""),
        ...(turnId ? { turnId } : {}),
      };
      const idx = base.uiBlocks.findIndex(
        (b) => b.id === id && (b.turnId ?? "") === (turnId ?? ""),
      );
      const uiBlocks =
        idx >= 0
          ? base.uiBlocks.map((b, i) => (i === idx ? nextBlock : b))
          : [...base.uiBlocks, nextBlock];
      return { ...base, uiBlocks };
    }

    case "agent.tool_use.delta": {
      const id = String(data.id ?? "");
      const delta = String(data.delta ?? "");
      if (!id || !delta) return base;
      const prevEntry = base.streamingToolArgs[id];
      return {
        ...base,
        streamingToolArgs: {
          ...base.streamingToolArgs,
          [id]: {
            id,
            name: typeof data.name === "string" && data.name ? data.name : prevEntry?.name ?? "tool",
            rawArgs: (prevEntry?.rawArgs ?? "") + delta,
          },
        },
      };
    }

    case "agent.tool_use": {
      const id = String(data.id ?? "");
      if (!id) return base;
      const existing = base.workGroups.findIndex((w) => w.id === id);
      const entry = {
        id,
        name: String(data.name ?? "tool"),
        input: data.input,
        status: "running",
        output: "",
        isError: false,
        turnId: data.turn_id,
        startedAt: event.created_at,
      };
      const workGroups =
        existing >= 0
          ? base.workGroups.map((w, idx) => (idx === existing ? { ...w, ...entry } : w))
          : [...base.workGroups, entry];
      let streamingToolArgs = base.streamingToolArgs;
      if (Object.prototype.hasOwnProperty.call(streamingToolArgs, id)) {
        const rest = { ...streamingToolArgs };
        delete rest[id];
        streamingToolArgs = rest;
      }
      return { ...base, workGroups, streamingToolArgs };
    }

    case "agent.tool_output.delta": {
      const id = String(data.tool_use_id ?? "");
      const delta = String(data.delta ?? "");
      if (!id || !delta) return base;
      const idx = base.workGroups.findIndex((w) => w.id === id);
      if (idx === -1) {
        return {
          ...base,
          workGroups: [
            ...base.workGroups,
            { id, name: "tool", input: undefined, status: "running", output: delta, isError: false },
          ],
        };
      }
      const next = [...base.workGroups];
      next[idx] = { ...next[idx], output: (next[idx].output ?? "") + delta };
      return { ...base, workGroups: next };
    }

    case "agent.tool_result": {
      const id = String(data.tool_use_id ?? "");
      const idx = base.workGroups.findIndex((w) => w.id === id);
      const resultText =
        typeof data.output === "string"
          ? data.output
          : data.output !== undefined
            ? JSON.stringify(data.output)
            : "";
      const status = data.is_error ? "failed" : "completed";
      if (idx === -1) {
        return {
          ...base,
          workGroups: [
            ...base.workGroups,
            { id, name: "tool", input: undefined, status, output: resultText, isError: Boolean(data.is_error) },
          ],
        };
      }
      const next = [...base.workGroups];
      next[idx] = {
        ...next[idx],
        status,
        isError: Boolean(data.is_error),
        output: resultText || next[idx].output,
        completedAt: event.created_at,
      };
      return { ...base, workGroups: next };
    }

    case "requires_action":
      return data.kind === "approval" || data.kind === "question" ? withAsks(base, [...base.openAsks, data]) : base;

    case "action.resolved":
      return closeAsk(base, data.ask_id);

    case "plan.updated": {
      return { ...base, tasks: summarizeTasks(data.steps, data.explanation) };
    }

    case "plan.proposed": {
      const planId = String(data.plan_id ?? "");
      const prevPlan = base.proposedPlan && base.proposedPlan.planId === planId ? base.proposedPlan : null;
      const proposedPlan = {
        planId,
        title: data.title ?? prevPlan?.title,
        plan: data.plan || prevPlan?.plan || "",
        status: data.status ?? "pending",
      };
      const next = { ...base, proposedPlan };
      next.phase = computePhase(next);
      return next;
    }

    case "plan.delta": {
      const planId = String(data.plan_id ?? "");
      const prevPlan = base.proposedPlan && base.proposedPlan.planId === planId ? base.proposedPlan : null;
      return {
        ...base,
        proposedPlan: {
          planId,
          title: prevPlan?.title,
          plan: (prevPlan?.plan ?? "") + String(data.delta ?? ""),
          status: prevPlan?.status ?? "pending",
        },
      };
    }

    case "agent.subagent": {
      const key = data.thread_id ?? data.title;
      const idx = base.subagents.findIndex((s) => (s.threadId ?? s.title) === key);
      const item = {
        threadId: data.thread_id,
        workspaceId: data.workspace_id ?? null,
        title: String(data.title ?? "Subagent"),
        status: String(data.status ?? "running"),
        summary: data.summary,
      };
      const subagents =
        idx >= 0
          ? base.subagents.map((s, i) => (i === idx ? item : s))
          : [...base.subagents, item];
      return { ...base, subagents };
    }

    case "checkpoint.created": {
      const item = {
        id: String(data.checkpoint_id ?? ""),
        ref: String(data.ref ?? ""),
        turnId: data.turn_id,
        label: data.label,
        createdAt: event.created_at,
      };
      return { ...base, checkpoints: [...base.checkpoints, item] };
    }

    case "session.usage": {
      return {
        ...base,
        usage: {
          input_tokens: Number(data.input_tokens ?? 0),
          output_tokens: Number(data.output_tokens ?? 0),
          cache_read_tokens: Number(data.cache_read_tokens ?? 0),
          cost_usd: Number(data.cost_usd ?? 0),
        },
      };
    }

    case "session.error": {
      return {
        ...base,
        status: "error",
        phase: "error",
        error: { code: String(data.code ?? "error"), message: String(data.message ?? "Unknown error") },
      };
    }

    default:
      return base;
  }
}

/** Hydrate initial state from `GET /threads/:id/snapshot`. Pure. */
export function hydrateThreadSnapshot(snapshot) {
  let state = {
    ...THREAD_INITIAL_STATE,
    seenSeqs: new Set(),
    thread: snapshot.thread ?? null,
    capabilities: snapshot.capabilities ?? null,
    hasMoreBefore: Boolean(snapshot.hasMoreBefore),
    oldestSeq: snapshot.oldestSeq ?? null,
    newestSeq: snapshot.newestSeq ?? null,
    queue: Array.isArray(snapshot.queue) ? snapshot.queue : [],
    status: "idle",
  };
  for (const ev of snapshot.events ?? []) {
    state = reduceThreadEvent(state, ev);
  }
  state.hasMoreBefore = Boolean(snapshot.hasMoreBefore) && !state.historyReplaced;
  return state;
}

/** Prepend older durable events returned by `GET /threads/:id/history?beforeSeq=...`. Pure. */
export function prependThreadHistory(current, page) {
  // Asked for before the conversation was edited.
  if (current.historyReplaced) return { ...current, hasMoreBefore: false };
  const olderEvents = Array.isArray(page.events) ? page.events : [];
  if (olderEvents.length === 0) {
    return { ...current, hasMoreBefore: Boolean(page.hasMoreBefore) };
  }
  let olderState = { ...THREAD_INITIAL_STATE, seenSeqs: new Set() };
  for (const ev of olderEvents) {
    olderState = reduceThreadEvent(olderState, ev);
  }
  const mergedSeen = new Set([...olderState.seenSeqs, ...current.seenSeqs]);
  const existingMsgIds = new Set(current.messages.map((m) => m.id));
  const prependedMessages = olderState.messages.filter((m) => !existingMsgIds.has(m.id));
  const existingWorkIds = new Set(current.workGroups.map((w) => w.id));
  const prependedWork = olderState.workGroups.filter((w) => !existingWorkIds.has(w.id));
  const uiBlockKey = (b) => `${b.turnId ?? ""}\0${b.id}`;
  const existingUiKeys = new Set(current.uiBlocks.map(uiBlockKey));
  const prependedUiBlocks = olderState.uiBlocks.filter((b) => !existingUiKeys.has(uiBlockKey(b)));
  return {
    ...current,
    seenSeqs: mergedSeen,
    messages: [...prependedMessages, ...current.messages],
    workGroups: [...prependedWork, ...current.workGroups],
    uiBlocks: [...prependedUiBlocks, ...current.uiBlocks],
    historyReplaced: olderState.historyReplaced,
    hasMoreBefore: Boolean(page.hasMoreBefore) && !olderState.historyReplaced,
    oldestSeq: page.oldestSeq ?? olderState.oldestSeq ?? current.oldestSeq,
  };
}
