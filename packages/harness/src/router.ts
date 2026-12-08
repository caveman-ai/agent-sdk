/**
 * Host-agnostic Pareto-Frontier model router.
 *
 * Classifies turn complexity (`fast` | `balanced` | `frontier`), applies prompt-cache
 * hysteresis so multi-turn threads do not thrash models unnecessarily, and optionally
 * blends in a remote scorer (such as a hosted gateway router) with strict timeout
 * and fail-open fallback to local Pareto selection.
 */

export type ModelTier = "fast" | "balanced" | "frontier";

export interface ParetoCandidate {
  /** Provider-qualified model spec, e.g. `"anthropic/claude-sonnet-4-6"`. */
  readonly model: string;
  readonly tier: ModelTier;
  /** Optional relative cost per 1M input tokens (used for Pareto tie-breaking within a tier). */
  readonly inputCostPerM?: number;
  /** Optional relative cost per 1M output tokens. */
  readonly outputCostPerM?: number;
  /** Optional typical median latency in ms. */
  readonly latencyMs?: number;
  /** Optional quality score in [0, 1] for tie-breaking when costs are close. */
  readonly qualityScore?: number;
  /** Optional priority override (higher wins when scores tie). */
  readonly priority?: number;
}

export interface ParetoRouteInput {
  readonly threadId?: string;
  readonly prompt: string;
  readonly interactionMode?: "default" | "plan";
  /** Turn index within the thread (0-based). */
  readonly turnIndex?: number;
  /** Retry/escalation attempt after a previous failure (0 = first attempt). */
  readonly retryAttempt?: number;
  /** Previous failure feedback triggering upward tier escalation. */
  readonly previousFailure?: string;
  /** Explicit tier floor requested by the caller. */
  readonly minTier?: ModelTier;
  /** Current conversation context size in tokens; used to avoid cold-cache model downgrades on warm threads. */
  readonly ctxTokens?: number;
  /** Force re-evaluation instead of holding sticky prompt-cache affinity. */
  readonly forceReevaluate?: boolean;
}

export interface ParetoDecision {
  readonly model: string;
  readonly tier: ModelTier;
  readonly reason: string;
  readonly source: "local_pareto" | "sticky_cache" | "remote_fusion";
  readonly stickyApplied: boolean;
}

export interface RemoteRouteScorer {
  (input: ParetoRouteInput, candidates: ReadonlyArray<ParetoCandidate>, signal: AbortSignal): Promise<{
    readonly model: string;
    readonly reason?: string;
  } | null>;
}

export interface ParetoRouterOptions {
  readonly candidates: ReadonlyArray<ParetoCandidate>;
  /**
   * How many consecutive follow-up turns to keep a thread pinned to its warm cached
   * model unless complexity escalates upward (default `4`). Set `0` to disable stickiness.
   */
  readonly stickyTurns?: number;
  /**
   * Context token threshold above which warm threads stay pinned to avoid paying a cold
   * prompt-cache rewrite on a mid-thread downgrade (default `40_000`, `0` disables).
   */
  readonly cacheProtectCtxTokens?: number;
  /** Optional remote scorer (e.g. Caveman Cloud gateway policy) blended with local fallback. */
  readonly remoteScorer?: RemoteRouteScorer;
  /** Hard timeout for `remoteScorer` before failing open to local Pareto (default `1200` ms). */
  readonly remoteTimeoutMs?: number;
  /** Maximum tracked threads in the hysteresis cache (default `512`). */
  readonly maxTrackedThreads?: number;
}

export interface ParetoRouter {
  route(input: ParetoRouteInput): Promise<ParetoDecision>;
  classify(input: ParetoRouteInput): { readonly tier: ModelTier; readonly reason: string };
  /** Clears prompt-cache stickiness for one thread or all threads. */
  resetThread(threadId?: string): void;
}

const TIER_RANK: Readonly<Record<ModelTier, number>> = {
  fast: 0,
  balanced: 1,
  frontier: 2,
};

const FRONTIER_SIGNAL_RE =
  /\b(architect(?:ure)?|migrate|migration|security|vulnerab|race\s+condition|deadlock|refactor\s+across|multi-?repo|distributed|consensus|root\s+cause|memory\s+leak|proof|adversarial|deep\s+dive|spec\s+for)\b/i;

const BALANCED_SIGNAL_RE =
  /\b(implement|build|create|fix|debug|test|endpoint|schema|component|hook|pipeline|workflow|integrate|review|optimize|performance|benchmark|typescript|golang|rust|python)\b/i;

const FAST_SIGNAL_RE =
  /^\s*(what\s+is|explain|summarize|rename|typo|format|lint|list|show|status|yes|no|ok|looks\s+good|continue|go\s+ahead)\b/i;

function maxTier(a: ModelTier, b: ModelTier): ModelTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

function escalateTier(tier: ModelTier, steps: number): ModelTier {
  const rank = Math.min(2, TIER_RANK[tier] + Math.max(0, steps));
  return rank === 0 ? "fast" : rank === 1 ? "balanced" : "frontier";
}

/** Deterministic local Pareto ranking within a tier: highest quality-to-cost efficiency first. */
function pickBestForTier(candidates: ReadonlyArray<ParetoCandidate>, desiredTier: ModelTier): ParetoCandidate {
  const desiredRank = TIER_RANK[desiredTier];
  // Prefer exact tier, then closest higher tier (never silently downgrade below desired if avoidable), then closest lower.
  const exact = candidates.filter((c) => c.tier === desiredTier);
  const pool =
    exact.length > 0
      ? exact
      : (() => {
          const higher = candidates
            .filter((c) => TIER_RANK[c.tier] > desiredRank)
            .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);
          if (higher.length > 0) {
            const closest = higher[0]!.tier;
            return higher.filter((c) => c.tier === closest);
          }
          const lower = candidates
            .filter((c) => TIER_RANK[c.tier] < desiredRank)
            .sort((a, b) => TIER_RANK[b.tier] - TIER_RANK[a.tier]);
          const closest = lower[0]!.tier;
          return lower.filter((c) => c.tier === closest);
        })();

  const score = (c: ParetoCandidate): number => {
    const quality = c.qualityScore ?? (c.tier === "frontier" ? 0.95 : c.tier === "balanced" ? 0.85 : 0.72);
    const blendedCost = (c.inputCostPerM ?? 3) * 0.7 + (c.outputCostPerM ?? 15) * 0.3;
    const latencyPenalty = (c.latencyMs ?? 800) / 10_000;
    const priorityBoost = (c.priority ?? 0) * 0.05;
    return quality / Math.log2(blendedCost + 2) - latencyPenalty + priorityBoost;
  };

  return [...pool].sort((a, b) => score(b) - score(a))[0]!;
}

export function createParetoRouter(options: ParetoRouterOptions): ParetoRouter {
  if (!options.candidates || options.candidates.length === 0) {
    throw new Error("createParetoRouter requires at least one candidate model.");
  }
  const candidates = [...options.candidates];
  const stickyTurns = Math.max(0, options.stickyTurns ?? 4);
  const cacheProtectCtxTokens = Math.max(0, options.cacheProtectCtxTokens ?? 40_000);
  const remoteTimeoutMs = Math.max(50, options.remoteTimeoutMs ?? 1200);
  const maxTrackedThreads = Math.max(16, options.maxTrackedThreads ?? 512);

  const threadAffinity = new Map<string, { candidate: ParetoCandidate; remainingSticky: number }>();

  const rememberAffinity = (threadId: string, candidate: ParetoCandidate) => {
    if (stickyTurns === 0) return;
    if (threadAffinity.has(threadId)) threadAffinity.delete(threadId);
    threadAffinity.set(threadId, { candidate, remainingSticky: stickyTurns });
    if (threadAffinity.size > maxTrackedThreads) {
      const oldest = threadAffinity.keys().next().value;
      if (oldest !== undefined) threadAffinity.delete(oldest);
    }
  };

  const classify = (input: ParetoRouteInput): { readonly tier: ModelTier; readonly reason: string } => {
    const text = input.prompt.trim();
    let tier: ModelTier = "balanced";
    let reason = "general coding/reasoning task";

    if (input.interactionMode === "plan") {
      tier = "frontier";
      reason = "plan mode architectural reasoning";
    } else if (FRONTIER_SIGNAL_RE.test(text) || text.length > 2200) {
      tier = "frontier";
      reason = text.length > 2200 ? "long high-context prompt" : "high-complexity architecture/debugging signal";
    } else if (FAST_SIGNAL_RE.test(text) && text.length < 240 && !BALANCED_SIGNAL_RE.test(text)) {
      tier = "fast";
      reason = "short lightweight turn";
    } else if (BALANCED_SIGNAL_RE.test(text) || text.length >= 240) {
      tier = "balanced";
      reason = "standard implementation/engineering turn";
    } else {
      tier = "fast";
      reason = "brief conversational turn";
    }

    if (input.minTier) {
      tier = maxTier(tier, input.minTier);
    }

    const retries = Math.max(0, input.retryAttempt ?? 0);
    if (retries > 0 || input.previousFailure) {
      const next = escalateTier(tier, Math.max(1, retries));
      if (next !== tier) {
        tier = next;
        reason = `escalated after failure (attempt ${retries + 1})`;
      }
    }

    return { tier, reason };
  };

  const route = async (input: ParetoRouteInput): Promise<ParetoDecision> => {
    const { tier: desiredTier, reason } = classify(input);

    // Prompt-cache hysteresis: keep warm thread model when it already satisfies desiredTier.
    if (input.threadId && !input.forceReevaluate && !(input.retryAttempt && input.retryAttempt > 0) && !input.previousFailure) {
      const existing = threadAffinity.get(input.threadId);
      if (existing && TIER_RANK[existing.candidate.tier] >= TIER_RANK[desiredTier]) {
        const highCtxProtect = cacheProtectCtxTokens > 0 && (input.ctxTokens ?? 0) >= cacheProtectCtxTokens;
        if (stickyTurns > 0 && existing.remainingSticky > 0) {
          existing.remainingSticky -= 1;
          return {
            model: existing.candidate.model,
            tier: existing.candidate.tier,
            reason: `prompt-cache sticky (${reason})`,
            source: "sticky_cache",
            stickyApplied: true,
          };
        }
        if (highCtxProtect) {
          return {
            model: existing.candidate.model,
            tier: existing.candidate.tier,
            reason: `prompt-cache context protect (${reason})`,
            source: "sticky_cache",
            stickyApplied: true,
          };
        }
      }
    }

    // Optional remote/Cloud fusion scorer with strict timeout and fail-open fallback.
    if (options.remoteScorer) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remoteTimeoutMs);
      try {
        const remote = await options.remoteScorer(input, candidates, controller.signal);
        if (remote) {
          const matched = candidates.find((c) => c.model === remote.model);
          if (matched) {
            if (input.threadId) rememberAffinity(input.threadId, matched);
            return {
              model: matched.model,
              tier: matched.tier,
              reason: remote.reason ?? `remote fusion (${reason})`,
              source: "remote_fusion",
              stickyApplied: false,
            };
          }
        }
      } catch {
        // Fail open to local Pareto selection.
      } finally {
        clearTimeout(timer);
      }
    }

    const picked = pickBestForTier(candidates, desiredTier);
    if (input.threadId) rememberAffinity(input.threadId, picked);
    return {
      model: picked.model,
      tier: picked.tier,
      reason,
      source: "local_pareto",
      stickyApplied: false,
    };
  };

  return {
    route,
    classify,
    resetThread(threadId?: string) {
      if (threadId === undefined) threadAffinity.clear();
      else threadAffinity.delete(threadId);
    },
  };
}
