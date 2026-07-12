import { describe, test, expect } from "bun:test";
import {
  isImageRejectionError,
  markModelVisionUnsupported,
  isModelVisionUnsupported,
} from "../llm";
import { stripImageContentWithVisionFallback } from "../chatHelpers";

describe("isImageRejectionError", () => {
  test("matches the DeepSeek image_url rejection", () => {
    const msg = "LLM API error 400: {\"error\":{\"message\":\"Failed to deserialize the JSON body into the target type: messages[1]: unknown variant `image_url`, expected `text`\"}}";
    expect(isImageRejectionError(msg)).toBe(true);
  });

  test("does not match a generic connectivity 400", () => {
    expect(isImageRejectionError("LLM API error 400: bad request (missing model)")).toBe(false);
  });

  test("does not match a 404", () => {
    expect(isImageRejectionError("LLM API error 404: not found")).toBe(false);
  });
});

describe("vision capability cache", () => {
  test("marks and reports a model as vision-unsupported", () => {
    const model = "deepseek-v4-pro-test-only";
    expect(isModelVisionUnsupported(model)).toBe(false);
    markModelVisionUnsupported(model);
    expect(isModelVisionUnsupported(model)).toBe(true);
  });

  test("an unmarked model is treated as capable", () => {
    expect(isModelVisionUnsupported("some-other-model")).toBe(false);
  });

  test("empty model name is never marked", () => {
    markModelVisionUnsupported("");
    expect(isModelVisionUnsupported("")).toBe(false);
  });
});

describe("stripImageContentWithVisionFallback", () => {
  test("replaces an undescribable image with a visible note and collapses to string", async () => {
    const conversation = [
      { role: "system", content: "sys" },
      {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          // Points at a file that doesn't exist → no vision round-trip, no description.
          { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
          { type: "text", text: `[Attached image: "ghost.png" — available at /api/uploads/does-not-exist-xyz.png. Use this path as start_frame for generate_video.]` },
        ],
      },
    ];

    await stripImageContentWithVisionFallback(conversation as any, "/tmp/uploads-nonexistent");

    const userMsg = conversation[1];
    expect(typeof userMsg.content).toBe("string"); // collapsed, no array/image_url left
    const text = userMsg.content as unknown as string;
    expect(text).toContain("could not be analyzed"); // visible note, not silently dropped
    expect(text).toContain("ghost.png");
    expect(text).toContain("/api/uploads/does-not-exist-xyz.png"); // path reference preserved
  });

  test("leaves string-content messages untouched", async () => {
    const conversation = [{ role: "user", content: "plain text, no images" }];
    await stripImageContentWithVisionFallback(conversation as any, "/tmp/uploads-nonexistent");
    expect(conversation[0].content).toBe("plain text, no images");
  });
});
