import { describe, test, expect } from "bun:test";
import {
  buildAuthoringUserMessage,
  extractCodeBlock,
} from "../prompt";

describe("extractCodeBlock", () => {
  test("pulls contents from a ```tsx fence", () => {
    const raw = "Here you go:\n```tsx\nexport default () => null;\n```\nEnjoy.";
    expect(extractCodeBlock(raw)).toBe("export default () => null;");
  });

  test("accepts typescript/ts/jsx/js/javascript fence labels", () => {
    for (const lang of ["typescript", "ts", "jsx", "js", "javascript"]) {
      const raw = `\`\`\`${lang}\nconst x = 1;\n\`\`\``;
      expect(extractCodeBlock(raw)).toBe("const x = 1;");
    }
  });

  test("accepts an unlabeled fence", () => {
    const raw = "```\nconst x = 1;\n```";
    expect(extractCodeBlock(raw)).toBe("const x = 1;");
  });

  test("returns trimmed raw content when no fence is present", () => {
    const raw = "  export default () => null;  ";
    expect(extractCodeBlock(raw)).toBe("export default () => null;");
  });

  test("takes only the first fence when the model emits multiple", () => {
    const raw = "```tsx\nA\n```\nmiddle\n```tsx\nB\n```";
    expect(extractCodeBlock(raw)).toBe("A");
  });

  test("handles a fence that spans multiple lines and preserves internals", () => {
    const src = `import React from "react";\nexport default function C() {\n  return <div/>;\n}`;
    const raw = `\`\`\`tsx\n${src}\n\`\`\``;
    expect(extractCodeBlock(raw)).toBe(src);
  });
});

describe("buildAuthoringUserMessage", () => {
  test("includes brief and duration on a fresh attempt", () => {
    const msg = buildAuthoringUserMessage({
      brief: "animate a number count-up from 0 to 100",
      durationSeconds: 3.5,
    });
    expect(msg).toContain("animate a number count-up from 0 to 100");
    expect(msg).toContain("3.50 seconds");
    expect(msg).not.toContain("Previous attempt failed");
  });

  test("includes style hints when provided", () => {
    const msg = buildAuthoringUserMessage({
      brief: "brief",
      durationSeconds: 2,
      styleHints: "Apple-keynote-style typography, deep blue gradient",
    });
    expect(msg).toContain("Apple-keynote-style typography");
  });

  test("on retry, surfaces the prior source and the specific errors", () => {
    const msg = buildAuthoringUserMessage({
      brief: "brief",
      durationSeconds: 2,
      previousFailure: {
        source: "import fs from 'fs';\nexport default () => null;",
        errors: ["import \"fs\" is not on the allowlist", "runtime render failed: boom"],
      },
    });
    expect(msg).toContain("Previous attempt failed");
    expect(msg).toContain("import \"fs\" is not on the allowlist");
    expect(msg).toContain("runtime render failed: boom");
    expect(msg).toContain("import fs from 'fs'");
    // Keep-what-worked nudge so the LLM patches instead of rewriting.
    expect(msg).toContain("Do not start over from scratch");
  });

  test("always ends with the emission instruction", () => {
    const msg = buildAuthoringUserMessage({
      brief: "brief",
      durationSeconds: 2,
    });
    // Fresh attempts emit via the submit_component tool call, not a fenced block.
    expect(msg.trim().endsWith("No fenced blocks, no prose around the call.")).toBe(true);
  });
});
