/**
 * Turn a validated TSX source string into a registered `custom.<hash>`
 * component that the Remotion bundle can render.
 *
 * Steps:
 *   1. Compute a content hash over the source (post-normalization) so
 *      identical generations collide into the same slot.
 *   2. Write source to infographics/custom/<hash>/index.tsx plus a tiny
 *      meta.json with the brief and timestamp.
 *   3. Rewrite infographics/customRegistry.generated.ts to static-import
 *      every current custom/<hash>/index.tsx.
 *   4. Invalidate the cached Remotion serveUrl so the next render picks
 *      up the new entry.
 */

import { createHash } from "crypto";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { existsSync } from "fs";
import { mkdir, readdir, rm, writeFile } from "fs/promises";
import { invalidateBundle } from "../remotionBundle";

export interface CompileResult {
  componentId: string;
  hash: string;
  sourceDir: string;
  indexPath: string;
}

export interface CompileMeta {
  brief?: string;
  createdAt: string;
}

/**
 * Resolve infographics/ from server code. Matches the resolution in
 * remotionBundle.ts so a packaged build works the same way.
 */
export function infographicsDir(): string {
  if (process.env.INFOGRAPHICS_DIR) return process.env.INFOGRAPHICS_DIR;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "..", "infographics"),
    resolve(process.cwd(), "infographics"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[candidates.length - 1];
}

function hashSource(source: string): string {
  return createHash("sha256").update(source).digest("hex").slice(0, 16);
}

export async function compileCustomComponent(
  source: string,
  meta: CompileMeta,
): Promise<CompileResult> {
  const hash = hashSource(source);
  const root = infographicsDir();
  const sourceDir = resolve(root, "custom", hash);
  const indexPath = resolve(sourceDir, "index.tsx");
  const metaPath = resolve(sourceDir, "meta.json");

  await mkdir(sourceDir, { recursive: true });
  await writeFile(indexPath, source, "utf8");
  await writeFile(
    metaPath,
    JSON.stringify({ ...meta, hash }, null, 2),
    "utf8",
  );

  await rewriteCustomRegistry(root);
  invalidateBundle();

  return {
    componentId: `custom.${hash}`,
    hash,
    sourceDir,
    indexPath,
  };
}

/**
 * Delete a compiled custom component from disk and rewrite the registry so
 * the dead import doesn't poison the next Vite build. Used as cleanup when
 * the smoke render (or any step after compile) fails — the source file
 * already passed static validation, so smoke failures are usually runtime
 * bugs we don't want to keep around.
 *
 * Silently no-ops on a missing directory; safe to call more than once.
 */
export async function removeCustomComponent(hash: string): Promise<void> {
  if (!/^[a-f0-9]{8,64}$/.test(hash)) return;
  const root = infographicsDir();
  const sourceDir = resolve(root, "custom", hash);
  await rm(sourceDir, { recursive: true, force: true });
  await rewriteCustomRegistry(root);
  invalidateBundle();
}

/**
 * Rewrite customRegistry.generated.ts to contain one import line per
 * `custom/<hash>/index.tsx` present on disk. Idempotent — safe to call
 * even when the set hasn't changed.
 */
export async function rewriteCustomRegistry(root?: string): Promise<void> {
  const base = root ?? infographicsDir();
  const customDir = resolve(base, "custom");
  const hashes = await listCustomHashes(customDir);

  const imports = hashes
    .map((h, i) => `import c_${i} from "./custom/${h}/index";`)
    .join("\n");
  const entries = hashes
    .map((h, i) => `  "custom.${h}": c_${i} as ComponentType<Record<string, unknown>>,`)
    .join("\n");

  const body = `/**
 * AUTO-GENERATED — do not edit by hand.
 *
 * Rewritten by server/lib/codegen/compile.ts whenever a custom component
 * is created or removed. Each entry maps a \`custom.<hash>\` id to the
 * default export of infographics/custom/<hash>/index.tsx.
 */

import type { ComponentType } from "react";
${imports ? imports + "\n" : ""}
export const CUSTOM_REGISTRY: Record<string, ComponentType<Record<string, unknown>>> = {${
    hashes.length ? "\n" + entries + "\n" : ""
  }};
`;

  const target = resolve(base, "customRegistry.generated.ts");
  await writeFile(target, body, "utf8");
}

async function listCustomHashes(customDir: string): Promise<string[]> {
  if (!existsSync(customDir)) return [];
  const entries = await readdir(customDir, { withFileTypes: true });
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (!/^[a-f0-9]{8,64}$/.test(e.name)) continue; // hex-only
    const indexPath = resolve(customDir, e.name, "index.tsx");
    if (existsSync(indexPath)) out.push(e.name);
  }
  out.sort();
  return out;
}
