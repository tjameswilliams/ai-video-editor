import { describe, test, expect } from "bun:test";
import { ApiError } from "../client";

describe("ApiError", () => {
  test("exposes status and parses a JSON body", () => {
    const err = new ApiError(422, JSON.stringify({ errors: ["missing default export", "used fs"] }));
    expect(err.status).toBe(422);
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ApiError);
    const body = err.body as { errors: string[] };
    expect(body.errors).toEqual(["missing default export", "used fs"]);
  });

  test("recovers authoring lastErrors from a 422 without regex-parsing the message", () => {
    const err = new ApiError(422, JSON.stringify({ lastErrors: ["render threw"] }));
    // This is exactly what the remotion editor consumer now does.
    const recovered =
      err.status === 422 && err.body && typeof err.body === "object"
        ? (err.body as Record<string, unknown>).lastErrors
        : null;
    expect(recovered).toEqual(["render threw"]);
  });

  test("keeps the raw text as body when the response is not JSON", () => {
    const err = new ApiError(500, "Internal Server Error");
    expect(err.body).toBe("Internal Server Error");
    expect(err.rawText).toBe("Internal Server Error");
  });

  test("preserves the legacy message format for any code still reading .message", () => {
    const err = new ApiError(404, "Not found");
    expect(err.message).toBe("API error 404: Not found");
  });

  test("handles an empty body without throwing", () => {
    const err = new ApiError(204, "");
    expect(err.body).toBeNull();
    expect(err.status).toBe(204);
  });
});
