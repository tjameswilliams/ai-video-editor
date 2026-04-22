/**
 * Tiny harness for unit-testing zustand slices in isolation.
 *
 * `createSlice` is the slice's StateCreator (its `(set, get, store) => slice`
 * function). `extra` lets a test inject other slices' state (e.g. `tracks`,
 * `project`) and stub cross-slice methods (`loadTracks`, `loadAssets`).
 *
 * The returned `state()` reads the current merged state; `set()` lets a test
 * mutate it directly (e.g. to simulate `loadTracks` updating `tracks`).
 */
export function makeSliceStore<TSlice extends object>(
  createSlice: (set: any, get: any, store: any) => TSlice,
  extra: Record<string, unknown> = {},
) {
  let state: any;
  const set = (partial: unknown) => {
    const next = typeof partial === "function" ? (partial as any)(state) : partial;
    state = { ...state, ...next };
  };
  const get = () => state;
  const slice = createSlice(set, get, {} as never);
  state = { ...slice, ...extra };
  return {
    state: () => state as TSlice & typeof extra,
    set,
    get,
  };
}
