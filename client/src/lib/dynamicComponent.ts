import { useEffect, useState } from "react";
import type { ComponentType } from "react";

type Resolver = Promise<ComponentType<Record<string, unknown>>>;

// Cache by hash@cacheBust so a previewVersion bump (after a save/patch)
// produces a fresh fetch + import while previously-loaded versions stay
// resolvable for any in-flight render that's still mounted. Bounded with simple
// LRU eviction so a long editing session (every save bumps cacheBust → a new
// key) doesn't grow this map without limit. Evicting a resolved entry is safe:
// a mounted render already holds its Comp; only a fresh load of that exact key
// would re-fetch.
const CACHE_LIMIT = 24;
const cache = new Map<string, Resolver>();

function cacheSet(key: string, value: Resolver) {
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Fetch /api/custom-components/<hash>/module.js (esbuild-compiled fresh from
 * disk by the server) and dynamic-import it as an ESM module. The component
 * resolves react/remotion via the importmap bridges in /_modules/ so it
 * shares the host bundle's React + Remotion singletons — no duplicate hooks,
 * no detached Player context.
 *
 * Bypasses the static client bundle entirely, so newly-authored custom
 * components play live without rebuilding the client (which is the whole
 * point of this whole song and dance for packaged Electron).
 */
export function loadDynamicComponent(
  hash: string,
  cacheBust: number = 0,
): Resolver {
  const key = `${hash}@${cacheBust}`;
  const existing = cache.get(key);
  if (existing) {
    // Refresh recency so an actively-used version isn't the next evicted.
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  let p: Resolver;

  p = (async () => {
    const url = `/api/custom-components/${hash}/module.js${cacheBust ? `?v=${cacheBust}` : ""}`;
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) {
      // 422 from the endpoint means esbuild compile failed — surface a
      // useful error so callers can fall back (typically to the smoke
      // poster) and the user sees something rather than a broken Player.
      let detail = "";
      try {
        const body = await res.json();
        detail = body?.message ?? body?.error ?? "";
      } catch { /* not JSON */ }
      throw new Error(`module fetch ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    const code = await res.text();
    const blob = new Blob([code], { type: "application/javascript" });
    const blobUrl = URL.createObjectURL(blob);
    try {
      const mod = await import(/* @vite-ignore */ blobUrl);
      const Comp = (mod.default ?? mod) as ComponentType<Record<string, unknown>>;
      if (typeof Comp !== "function") {
        throw new Error("module did not export a default React component");
      }
      return Comp;
    } finally {
      // Revoke after the import resolves — the browser has the module
      // graph in memory now and no longer needs the blob URL.
      URL.revokeObjectURL(blobUrl);
    }
  })();

  // On failure, drop the cache entry so a subsequent reload retries
  // instead of returning the same rejected promise forever.
  p.catch(() => cache.delete(key));
  cacheSet(key, p);
  return p;
}

export interface DynamicComponentState {
  Comp: ComponentType<Record<string, unknown>> | null;
  loading: boolean;
  error: string | null;
}

/**
 * React hook around loadDynamicComponent. Returns null Comp while loading
 * or on error; the caller decides what to render in those states (typically
 * the smoke poster as a graceful fallback).
 */
export function useDynamicComponent(
  hash: string | null,
  cacheBust: number = 0,
): DynamicComponentState {
  const [state, setState] = useState<DynamicComponentState>({
    Comp: null,
    loading: !!hash,
    error: null,
  });

  useEffect(() => {
    if (!hash) {
      setState({ Comp: null, loading: false, error: null });
      return;
    }
    let cancelled = false;
    setState({ Comp: null, loading: true, error: null });
    loadDynamicComponent(hash, cacheBust)
      .then((Comp) => {
        if (cancelled) return;
        setState({ Comp, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[dynamic-load] ${hash} failed:`, message);
        setState({ Comp: null, loading: false, error: message });
      });
    return () => {
      cancelled = true;
    };
  }, [hash, cacheBust]);

  return state;
}
