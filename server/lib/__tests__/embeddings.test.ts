import { describe, test, expect } from "bun:test";
import { cosineSimilarity } from "../embeddings";

describe("cosineSimilarity", () => {
  test("returns 1.0 for identical vectors", () => {
    const v = [1, 2, 3, 4, 5];
    expect(cosineSimilarity(v, v)).toBeCloseTo(1.0, 5);
  });

  test("returns 0.0 for orthogonal vectors", () => {
    const a = [1, 0, 0];
    const b = [0, 1, 0];
    expect(cosineSimilarity(a, b)).toBeCloseTo(0.0, 5);
  });

  test("returns -1.0 for opposite vectors", () => {
    const a = [1, 0, 0];
    const b = [-1, 0, 0];
    expect(cosineSimilarity(a, b)).toBeCloseTo(-1.0, 5);
  });

  test("returns 0.0 for zero vector", () => {
    const a = [1, 2, 3];
    const b = [0, 0, 0];
    expect(cosineSimilarity(a, b)).toBe(0);
  });

  test("handles high-dimensional vectors", () => {
    const dim = 1536; // typical embedding dimension
    const a = Array.from({ length: dim }, (_, i) => Math.sin(i));
    const b = Array.from({ length: dim }, (_, i) => Math.sin(i + 0.1));
    const sim = cosineSimilarity(a, b);
    expect(sim).toBeGreaterThan(0.9); // very similar vectors
    expect(sim).toBeLessThanOrEqual(1.0);
  });

  test("is symmetric", () => {
    const a = [1, 2, 3];
    const b = [4, 5, 6];
    expect(cosineSimilarity(a, b)).toBeCloseTo(cosineSimilarity(b, a), 10);
  });

  test("is scale-invariant", () => {
    const a = [1, 2, 3];
    const b = [2, 4, 6]; // a * 2
    expect(cosineSimilarity(a, b)).toBeCloseTo(1.0, 5);
  });
});
