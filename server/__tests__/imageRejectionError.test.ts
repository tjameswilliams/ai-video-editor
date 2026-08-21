/**
 * Vision-rejection detection: errors that mean "this model cannot accept image
 * content" must be recognized across providers' phrasings, so the agent loop
 * can strip images (describing them via the configured vision model) and retry
 * instead of surfacing an unrecoverable error. Transient or unrelated 400s must
 * NOT match, or a healthy request would get its images silently stripped.
 */

import { test, expect } from "bun:test";
import { isImageRejectionError } from "../lib/llm";

test("detects DeepSeek v4 'does not support image' rejection", () => {
  expect(isImageRejectionError(
    'LLM API error 400: {"error":{"message":"This model does not support image","type":"invalid_request_error","param":null,"code":"invalid_request_error"}}'
  )).toBe(true);
});

test("detects image_url variant rejections", () => {
  expect(isImageRejectionError("unknown field image_url in message content")).toBe(true);
  expect(isImageRejectionError("data did not match any variant of untagged enum: unknown variant `image_url`")).toBe(true);
});

test("detects 'unknown variant image' rejections", () => {
  expect(isImageRejectionError("unknown variant `image`, expected `text`")).toBe(true);
});

test("detects 'not supported' phrasings", () => {
  expect(isImageRejectionError("image input is not supported for this model")).toBe(true);
  expect(isImageRejectionError("Images are not supported")).toBe(true);
  expect(isImageRejectionError("vision is not supported by this endpoint")).toBe(true);
  expect(isImageRejectionError("This model does not support vision")).toBe(true);
});

test("does not match unrelated errors", () => {
  expect(isImageRejectionError("connection refused")).toBe(false);
  expect(isImageRejectionError("LLM API error 429: rate limit exceeded")).toBe(false);
  expect(isImageRejectionError("LLM API error 400: max_tokens exceeds model limit")).toBe(false);
  expect(isImageRejectionError("failed to decode image: corrupt JPEG data")).toBe(false);
  expect(isImageRejectionError("function calling is not supported by this model")).toBe(false);
});
