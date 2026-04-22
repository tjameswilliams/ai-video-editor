import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { tmpdir } from "os";

import { compileCustomComponent, rewriteCustomRegistry } from "../compile";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_INFOGRAPHICS = resolve(HERE, "..", "..", "..", "..", "infographics");
const BACKUP_REGISTRY = readFileSync(
  resolve(REAL_INFOGRAPHICS, "customRegistry.generated.ts"),
  "utf8",
);

let tempDir: string;

/**
 * Point INFOGRAPHICS_DIR at a throwaway tree so these tests don't scribble
 * into the real infographics/custom/ directory or the shared registry file.
 */
beforeAll(() => {
  tempDir = mkdtempSync(resolve(tmpdir(), "codegen-compile-"));
  // Seed the temp infographics dir with a stub registry so rewrite has
  // something to overwrite.
  writeFileSync(
    resolve(tempDir, "customRegistry.generated.ts"),
    "export const CUSTOM_REGISTRY = {};\n",
    "utf8",
  );
  process.env.INFOGRAPHICS_DIR = tempDir;
});

afterAll(() => {
  delete process.env.INFOGRAPHICS_DIR;
  rmSync(tempDir, { recursive: true, force: true });
  // Restore the real stub file in case something leaked.
  writeFileSync(
    resolve(REAL_INFOGRAPHICS, "customRegistry.generated.ts"),
    BACKUP_REGISTRY,
    "utf8",
  );
});

const SAMPLE_SOURCE = `
import React from "react";
import { AbsoluteFill, useCurrentFrame, interpolate } from "remotion";

export default function Pulse() {
  const frame = useCurrentFrame();
  const s = interpolate(frame, [0, 20], [0.8, 1.2], { extrapolateRight: "clamp" });
  return (
    <AbsoluteFill style={{ background: "#111", color: "#fff" }}>
      <div style={{ transform: "scale(" + s + ")" }}>hello</div>
    </AbsoluteFill>
  );
}
`;

describe("compileCustomComponent", () => {
  test("writes source + meta and regenerates registry", async () => {
    const res = await compileCustomComponent(SAMPLE_SOURCE, {
      brief: "test pulse",
      createdAt: "2026-04-19T00:00:00Z",
    });

    expect(res.componentId).toMatch(/^custom\.[a-f0-9]{16}$/);
    expect(existsSync(res.indexPath)).toBe(true);
    expect(readFileSync(res.indexPath, "utf8")).toBe(SAMPLE_SOURCE);

    const metaPath = resolve(res.sourceDir, "meta.json");
    expect(existsSync(metaPath)).toBe(true);
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    expect(meta.brief).toBe("test pulse");
    expect(meta.hash).toBe(res.hash);

    const registry = readFileSync(
      resolve(tempDir, "customRegistry.generated.ts"),
      "utf8",
    );
    expect(registry).toContain(`"custom.${res.hash}"`);
    expect(registry).toContain(`./custom/${res.hash}/index`);
  });

  test("same source yields the same hash (content-addressed)", async () => {
    const a = await compileCustomComponent(SAMPLE_SOURCE, {
      createdAt: "2026-04-19T00:00:00Z",
    });
    const b = await compileCustomComponent(SAMPLE_SOURCE, {
      createdAt: "2026-04-19T00:00:01Z",
    });
    expect(a.componentId).toBe(b.componentId);
  });

  test("rewriteCustomRegistry handles empty custom dir", async () => {
    // Isolate to a fresh dir with no custom/ entries.
    const emptyDir = mkdtempSync(resolve(tmpdir(), "codegen-empty-"));
    try {
      await rewriteCustomRegistry(emptyDir);
      const out = readFileSync(
        resolve(emptyDir, "customRegistry.generated.ts"),
        "utf8",
      );
      expect(out).toContain("CUSTOM_REGISTRY");
      expect(out).not.toContain("./custom/");
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
