import { describe, test, expect } from "bun:test";
import { createDebouncedSave, type TimerAdapter } from "../debouncedSave";

/** A controllable timer so we can advance "time" deterministically. */
function fakeTimers() {
  let nextId = 1;
  const scheduled = new Map<number, () => void>();
  const adapter: TimerAdapter = {
    set(fn) {
      const id = nextId++;
      scheduled.set(id, fn);
      return id;
    },
    clear(id) {
      scheduled.delete(id);
    },
  };
  return {
    adapter,
    /** Run whatever timer is currently pending (the debounce only ever has one). */
    tick() {
      const entries = [...scheduled.entries()];
      scheduled.clear();
      for (const [, fn] of entries) fn();
    },
    pendingCount: () => scheduled.size,
  };
}

describe("createDebouncedSave", () => {
  test("saves the value once after the debounce fires", () => {
    const timers = fakeTimers();
    const saved: string[] = [];
    const d = createDebouncedSave<string>((v) => saved.push(v), 600, timers.adapter);

    d.schedule("a");
    expect(saved).toEqual([]); // not yet
    timers.tick();
    expect(saved).toEqual(["a"]);
  });

  test("coalesces rapid changes into one save of the latest value", () => {
    const timers = fakeTimers();
    const saved: string[] = [];
    const d = createDebouncedSave<string>((v) => saved.push(v), 600, timers.adapter);

    d.schedule("a");
    d.schedule("b");
    d.schedule("c");
    expect(timers.pendingCount()).toBe(1); // old timers were cleared
    timers.tick();
    expect(saved).toEqual(["c"]);
  });

  test("flush persists the pending value immediately (the unmount case)", () => {
    const timers = fakeTimers();
    const saved: string[] = [];
    const d = createDebouncedSave<string>((v) => saved.push(v), 600, timers.adapter);

    d.schedule("draft-in-flight");
    expect(d.hasPending()).toBe(true);
    d.flush(); // e.g. component unmounting before the timer elapsed
    expect(saved).toEqual(["draft-in-flight"]);
    expect(d.hasPending()).toBe(false);
  });

  test("flush is a no-op when nothing is pending, and never double-saves", () => {
    const timers = fakeTimers();
    const saved: string[] = [];
    const d = createDebouncedSave<string>((v) => saved.push(v), 600, timers.adapter);

    d.flush(); // nothing scheduled
    expect(saved).toEqual([]);

    d.schedule("x");
    d.flush();
    timers.tick(); // the already-cleared timer must not fire again
    expect(saved).toEqual(["x"]);
  });

  test("cancel drops the pending value without saving", () => {
    const timers = fakeTimers();
    const saved: string[] = [];
    const d = createDebouncedSave<string>((v) => saved.push(v), 600, timers.adapter);

    d.schedule("y");
    d.cancel();
    expect(d.hasPending()).toBe(false);
    timers.tick();
    d.flush();
    expect(saved).toEqual([]);
  });
});
