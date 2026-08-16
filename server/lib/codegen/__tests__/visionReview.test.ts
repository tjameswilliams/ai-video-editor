import { describe, test, expect } from "bun:test";
import { parseReview } from "../visionReview";

describe("parseReview", () => {
  test("accepts clean looksGood=true payload", () => {
    const r = parseReview(`{"looksGood":true,"critique":""}`);
    expect(r.looksGood).toBe(true);
    expect(r.critique).toBeUndefined();
  });

  test("accepts looksGood=false with actionable critique", () => {
    const r = parseReview(
      `{"looksGood":false,"critique":"Title text is clipped off the right edge"}`,
    );
    expect(r.looksGood).toBe(false);
    expect(r.critique).toBe("Title text is clipped off the right edge");
  });

  test("accepts stringified boolean `\"true\"` from loose models", () => {
    const r = parseReview(`{"looksGood":"true","critique":""}`);
    expect(r.looksGood).toBe(true);
  });

  test("treats looksGood=false with empty critique as pass (unactionable)", () => {
    // Subjective thumbs-down with no repair direction - we pass it so the
    // author loop doesn't burn retries on unfixable feedback.
    const r = parseReview(`{"looksGood":false,"critique":""}`);
    expect(r.looksGood).toBe(true);
  });

  test("treats looksGood=false with only whitespace critique as pass", () => {
    const r = parseReview(`{"looksGood":false,"critique":"   "}`);
    expect(r.looksGood).toBe(true);
  });

  test("extracts JSON embedded in prose or markdown fences", () => {
    const r = parseReview(
      "Looks great. ```json\n{\"looksGood\":true,\"critique\":\"\"}\n```",
    );
    expect(r.looksGood).toBe(true);
  });

  test("returns pass when no JSON object is present", () => {
    const r = parseReview("It looks fine to me.");
    expect(r.looksGood).toBe(true);
    expect(r.critique).toBeUndefined();
  });

  test("returns pass when JSON is malformed", () => {
    // Bad trailing comma, unquoted key - should degrade to pass, not throw.
    const r = parseReview(`{looksGood: false, critique: "broken,}`);
    expect(r.looksGood).toBe(true);
  });

  test("strips whitespace around the critique", () => {
    const r = parseReview(
      `{"looksGood":false,"critique":"   revise the font size   "}`,
    );
    expect(r.looksGood).toBe(false);
    expect(r.critique).toBe("revise the font size");
  });

  test("missing looksGood defaults to pass", () => {
    const r = parseReview(`{"critique":"something"}`);
    expect(r.looksGood).toBe(true);
  });
});
