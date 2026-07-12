import { describe, test, expect } from "bun:test";
import { buildCustomToolMessages } from "../customTool";

type ContentPart = { type: "image_url"; image_url: { url: string } } | { type: "text"; text: string };

describe("buildCustomToolMessages", () => {
  test("returns a plain-string user message when no images are supplied", () => {
    const msgs = buildCustomToolMessages("sys", "hello", []);
    expect(msgs).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
    ]);
  });

  test("emits image_url parts followed by the prompt text when images are present", () => {
    const msgs = buildCustomToolMessages("sys", "look at these", [
      "data:image/png;base64,AAA",
      "data:image/jpeg;base64,BBB",
    ]);
    expect(msgs[0]).toEqual({ role: "system", content: "sys" });
    expect(msgs[1].role).toBe("user");
    const content = msgs[1].content as ContentPart[];
    expect(Array.isArray(content)).toBe(true);
    expect(content).toHaveLength(3);
    expect(content[0]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } });
    expect(content[1]).toEqual({ type: "image_url", image_url: { url: "data:image/jpeg;base64,BBB" } });
    expect(content[2]).toEqual({ type: "text", text: "look at these" });
  });

  test("preserves image order so the agent's caller order matches the wire payload", () => {
    const urls = ["data:image/png;base64,A", "data:image/png;base64,B", "data:image/png;base64,C"];
    const msgs = buildCustomToolMessages("sys", "p", urls);
    const content = msgs[1].content as ContentPart[];
    const imageUrls = content
      .filter((c): c is { type: "image_url"; image_url: { url: string } } => c.type === "image_url")
      .map((c) => c.image_url.url);
    expect(imageUrls).toEqual(urls);
  });
});
