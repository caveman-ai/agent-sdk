"use client";

/**
 * Mid-stream UI state preservation store and React hook.
 *
 * Interactive UI blocks (checklists, tabs, code block expand/wrap toggles) can be
 * interacted with while the assistant response is still streaming. Storing local
 * interaction state keyed by `(scopeKey, blockId)` outside the ephemeral markdown
 * block tree ensures incoming chunks or block regroupings never reset user inputs.
 */

import { useCallback, useRef, useSyncExternalStore } from "react";

const DEFAULT_MAX_SCOPES = 64;

/** Pure, framework-agnostic store preserving per-block interactive state across stream updates. */
export function createPreservedStateStore({ maxScopes = DEFAULT_MAX_SCOPES } = {}) {
  const scopes = new Map();
  const listeners = new Map();
  const scopeSubscriberCounts = new Map();

  function touchScope(scopeKey, map) {
    scopes.delete(scopeKey);
    scopes.set(scopeKey, map);
  }

  function listenerKey(scopeKey, blockId) {
    return `${scopeKey}\0${blockId}`;
  }

  function emit(scopeKey, blockId) {
    const subs = listeners.get(listenerKey(scopeKey, blockId));
    if (!subs) return;
    for (const fn of subs) fn();
  }

  function evictOldest(keepScopeKey) {
    // Prefer evicting an unsubscribed (inactive) scope first.
    let candidate;
    for (const key of scopes.keys()) {
      if (key === keepScopeKey) continue;
      if ((scopeSubscriberCounts.get(key) ?? 0) === 0) {
        candidate = key;
        break;
      }
      if (candidate === undefined) candidate = key;
    }
    if (candidate === undefined) return false;
    const map = scopes.get(candidate);
    const keys = map ? [...map.keys()] : [];
    scopes.delete(candidate);
    for (const blockId of keys) emit(candidate, blockId);
    return true;
  }

  function scopeMap(scopeKey, create) {
    let map = scopes.get(scopeKey);
    if (!map && create) {
      map = new Map();
      scopes.set(scopeKey, map);
      while (scopes.size > maxScopes) {
        if (!evictOldest(scopeKey)) break;
      }
    } else if (map) {
      touchScope(scopeKey, map);
    }
    return map;
  }

  return {
    get(scopeKey, blockId, fallback) {
      const map = scopes.get(scopeKey);
      if (!map) return fallback;
      touchScope(scopeKey, map);
      if (!map.has(blockId)) return fallback;
      return map.get(blockId);
    },
    set(scopeKey, blockId, nextOrUpdater, fallback) {
      const map = scopeMap(scopeKey, true);
      const prev = map.has(blockId) ? map.get(blockId) : fallback;
      const next = typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
      if (Object.is(prev, next) && map.has(blockId)) return next;
      map.set(blockId, next);
      emit(scopeKey, blockId);
      return next;
    },
    clearScope(scopeKey) {
      const map = scopes.get(scopeKey);
      if (!map) return;
      const keys = [...map.keys()];
      scopes.delete(scopeKey);
      for (const blockId of keys) emit(scopeKey, blockId);
    },
    subscribe(scopeKey, blockId, listener) {
      const existing = scopes.get(scopeKey);
      if (existing) touchScope(scopeKey, existing);
      const key = listenerKey(scopeKey, blockId);
      let subs = listeners.get(key);
      if (!subs) {
        subs = new Set();
        listeners.set(key, subs);
      }
      subs.add(listener);
      scopeSubscriberCounts.set(scopeKey, (scopeSubscriberCounts.get(scopeKey) ?? 0) + 1);
      return () => {
        subs.delete(listener);
        if (subs.size === 0) listeners.delete(key);
        const nextCount = (scopeSubscriberCounts.get(scopeKey) ?? 1) - 1;
        if (nextCount <= 0) scopeSubscriberCounts.delete(scopeKey);
        else scopeSubscriberCounts.set(scopeKey, nextCount);
      };
    },
    size() {
      return scopes.size;
    },
  };
}

const defaultStore = createPreservedStateStore();

/**
 * React hook that preserves interactive UI block state across streaming updates,
 * markdown reparses, and block remounts under a stable `(scopeKey, blockId)` identity.
 */
export function usePreservedBlockState(scopeKey, blockId, initialState, store = defaultStore) {
  // Keep fallback referentially stable per `(store, scopeKey, blockId)` so inline
  // object/array literals never retrigger `useSyncExternalStore` loops.
  const fallbackRef = useRef({ store, scopeKey, blockId, value: initialState });
  if (
    fallbackRef.current.store !== store ||
    fallbackRef.current.scopeKey !== scopeKey ||
    fallbackRef.current.blockId !== blockId
  ) {
    fallbackRef.current = { store, scopeKey, blockId, value: initialState };
  }
  const subscribe = useCallback(
    (listener) => store.subscribe(scopeKey, blockId, listener),
    [store, scopeKey, blockId],
  );
  const getSnapshot = useCallback(
    () => store.get(scopeKey, blockId, fallbackRef.current.value),
    [store, scopeKey, blockId],
  );
  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setValue = useCallback(
    (next) => store.set(scopeKey, blockId, next, fallbackRef.current.value),
    [store, scopeKey, blockId],
  );
  return [value, setValue];
}
