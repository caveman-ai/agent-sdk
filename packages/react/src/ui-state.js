"use client";

/**
 * Mid-stream UI state preservation store and React hook.
 *
 * Interactive UI blocks (checklists, tabs, code block expand/wrap toggles) can be
 * interacted with while the assistant response is still streaming. Storing local
 * interaction state keyed by `(scopeKey, blockId)` outside the ephemeral markdown
 * block tree ensures incoming chunks or block regroupings never reset user inputs.
 */

import { useCallback, useSyncExternalStore } from "react";

const DEFAULT_MAX_SCOPES = 64;

/** Pure, framework-agnostic store preserving per-block interactive state across stream updates. */
export function createPreservedStateStore({ maxScopes = DEFAULT_MAX_SCOPES } = {}) {
  const scopes = new Map();
  const listeners = new Map();

  function scopeMap(scopeKey, create) {
    let map = scopes.get(scopeKey);
    if (!map && create) {
      map = new Map();
      scopes.set(scopeKey, map);
      while (scopes.size > maxScopes) {
        const oldest = scopes.keys().next().value;
        if (oldest === scopeKey) break;
        scopes.delete(oldest);
      }
    } else if (map) {
      // Touch for LRU ordering.
      scopes.delete(scopeKey);
      scopes.set(scopeKey, map);
    }
    return map;
  }

  function listenerKey(scopeKey, blockId) {
    return `${scopeKey}\0${blockId}`;
  }

  function emit(scopeKey, blockId) {
    const subs = listeners.get(listenerKey(scopeKey, blockId));
    if (!subs) return;
    for (const fn of subs) fn();
  }

  return {
    get(scopeKey, blockId, fallback) {
      const map = scopes.get(scopeKey);
      if (!map || !map.has(blockId)) return fallback;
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
      const key = listenerKey(scopeKey, blockId);
      let subs = listeners.get(key);
      if (!subs) {
        subs = new Set();
        listeners.set(key, subs);
      }
      subs.add(listener);
      return () => {
        subs.delete(listener);
        if (subs.size === 0) listeners.delete(key);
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
  const subscribe = useCallback(
    (listener) => store.subscribe(scopeKey, blockId, listener),
    [store, scopeKey, blockId],
  );
  const getSnapshot = useCallback(
    () => store.get(scopeKey, blockId, initialState),
    [store, scopeKey, blockId, initialState],
  );
  const value = useSyncExternalStore(subscribe, getSnapshot, () => initialState);
  const setValue = useCallback(
    (next) => store.set(scopeKey, blockId, next, initialState),
    [store, scopeKey, blockId, initialState],
  );
  return [value, setValue];
}
