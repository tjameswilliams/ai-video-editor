/**
 * A small debounced-save coordinator. Schedules a save after a quiet window,
 * coalescing rapid changes into a single write of the latest value — but,
 * crucially, exposes `flush()` so a component can persist the pending value on
 * unmount / context-switch instead of silently dropping it (the classic
 * "cleared the timer but never wrote" data-loss bug).
 *
 * Timers are injectable so the behavior is unit-testable without real time.
 */
export interface DebouncedSave<T> {
  /** Queue `value`; supersedes any still-pending value and restarts the timer. */
  schedule(value: T): void;
  /** Persist the pending value now (if any) and clear the timer. Safe to call repeatedly. */
  flush(): void;
  /** Drop the pending value without saving. */
  cancel(): void;
  /** True while a value is queued but not yet saved. */
  hasPending(): boolean;
}

export interface TimerAdapter {
  set(fn: () => void, ms: number): number;
  clear(id: number): void;
}

const defaultTimers: TimerAdapter = {
  set: (fn, ms) => setTimeout(fn, ms) as unknown as number,
  clear: (id) => clearTimeout(id),
};

export function createDebouncedSave<T>(
  save: (value: T) => void,
  delayMs: number,
  timers: TimerAdapter = defaultTimers,
): DebouncedSave<T> {
  let timerId: number | null = null;
  let pending: { value: T } | null = null;

  function clearTimer() {
    if (timerId !== null) {
      timers.clear(timerId);
      timerId = null;
    }
  }

  function fire() {
    clearTimer();
    if (!pending) return;
    const { value } = pending;
    pending = null;
    save(value);
  }

  return {
    schedule(value: T) {
      pending = { value };
      clearTimer();
      timerId = timers.set(fire, delayMs);
    },
    flush() {
      fire();
    },
    cancel() {
      clearTimer();
      pending = null;
    },
    hasPending() {
      return pending !== null;
    },
  };
}
