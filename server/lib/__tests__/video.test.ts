import { describe, test, expect } from "bun:test";
import { computeEffectiveDuration } from "../video";

describe("computeEffectiveDuration", () => {
  test("speed=1 returns rawDur unchanged", () => {
    expect(computeEffectiveDuration(10, 1, 0, 0)).toBe(10);
  });

  test("speed=2 with no ramps returns rawDur/2", () => {
    expect(computeEffectiveDuration(10, 2, 0, 0)).toBeCloseTo(5, 5);
  });

  test("speed=0.5 with no ramps returns rawDur*2", () => {
    expect(computeEffectiveDuration(10, 0.5, 0, 0)).toBeCloseTo(20, 5);
  });

  test("speed=3 with no ramps", () => {
    expect(computeEffectiveDuration(9, 3, 0, 0)).toBeCloseTo(3, 5);
  });

  test("with rampIn only", () => {
    const result = computeEffectiveDuration(10, 2, 3, 0);
    // rampIn segment (3s raw) ramps from 1x to 2x, middle (7s raw) at 2x
    // Result should be between rawDur/2 and rawDur (ramp slows part down)
    expect(result).toBeGreaterThan(5);
    expect(result).toBeLessThan(10);
  });

  test("with rampOut only", () => {
    const result = computeEffectiveDuration(10, 2, 0, 3);
    expect(result).toBeGreaterThan(5);
    expect(result).toBeLessThan(10);
  });

  test("with both ramps", () => {
    const result = computeEffectiveDuration(10, 2, 2, 2);
    expect(result).toBeGreaterThan(5);
    expect(result).toBeLessThan(10);
  });

  test("clamps ramps when they exceed rawDur", () => {
    const result = computeEffectiveDuration(4, 2, 5, 5);
    // ramps get scaled down to total 4s
    expect(result).toBeGreaterThan(0);
    expect(result).toBeLessThan(4);
  });

  test("speed < 1 with ramps", () => {
    const result = computeEffectiveDuration(10, 0.5, 2, 2);
    // Slowing down should increase duration
    expect(result).toBeGreaterThan(10);
  });
});
