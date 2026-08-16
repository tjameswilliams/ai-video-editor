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
import { existsSync, readFileSync, statSync } from "fs";
import { mkdir, readdir, rm, writeFile } from "fs/promises";
import { invalidateBundle } from "../remotionBundle";
// NOTE: do not import db/client at the top level - it has top-level await
// (the bun-vs-node driver pick), which would propagate async-init through
// every importer of this file. esbuild's __esm bundling can't always lift
// the wrapper to async, so transitive dependents (e.g. remotionBundle) end
// up with `await` inside non-async wrappers and the bundle fails to parse
// in Electron. Dynamic-import inside the function instead.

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
    // Dev: server/lib/codegen → ../../../infographics. Packaged Electron:
    // the server is flattened into electron/dist/main.mjs, so import.meta.url
    // sits two levels below the app root that contains infographics/.
    resolve(here, "..", "..", "..", "infographics"),
    resolve(here, "..", "..", "infographics"),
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

/**
 * Content hash of `infographics/custom/<dirHash>/index.tsx` as it lives on
 * disk *right now*. Both the Remotion render cache and the Remotion bundle
 * cache fold this into their keys so that an in-place edit of the source
 * (via the Edit tool, a manual file rewrite, a git checkout, etc.) busts
 * stale cache entries automatically.
 *
 * Returns null when the file is missing or `componentId` doesn't look like
 * a `custom.*` id - callers should treat that as "no source factor" and
 * key only on what they already had.
 */
const sourceHashCache = new Map<string, { mtimeMs: number; size: number; hash: string }>();
export function customComponentSourceHash(componentId: string): string | null {
  if (!componentId.startsWith("custom.")) return null;
  const dirHash = componentId.slice("custom.".length);
  if (!/^[a-f0-9]{8,64}$/.test(dirHash)) return null;
  const indexPath = resolve(infographicsDir(), "custom", dirHash, "index.tsx");
  let st;
  try {
    st = statSync(indexPath);
  } catch {
    return null;
  }
  const cached = sourceHashCache.get(indexPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.hash;
  }
  let buf: Buffer;
  try {
    buf = readFileSync(indexPath);
  } catch {
    return null;
  }
  const hash = createHash("sha256").update(buf).digest("hex").slice(0, 16);
  sourceHashCache.set(indexPath, { mtimeMs: st.mtimeMs, size: st.size, hash });
  return hash;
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
 * the smoke render (or any step after compile) fails - the source file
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

  // Drop the per-component chat thread, but only if nothing else references
  // this hash anymore. The artifact is gone, so the conversation about it is
  // dead - but if a sibling overlay or styleguide animation still uses the
  // same hash (rare; ref-counted callers normally check first), keep it.
  try {
    const [{ db, schema }, { eq }] = await Promise.all([
      import("../../db/client"),
      import("drizzle-orm"),
    ]);
    const overlaysUsing = await db.select({ id: schema.overlays.id })
      .from(schema.overlays)
      .where(eq(schema.overlays.component, `custom.${hash}`))
      .limit(1);
    if (overlaysUsing.length > 0) return;
    const animsUsing = await db.select({ id: schema.styleguideAnimations.id })
      .from(schema.styleguideAnimations)
      .where(eq(schema.styleguideAnimations.componentHash, hash))
      .limit(1);
    if (animsUsing.length > 0) return;
    await db.delete(schema.componentChatMessages)
      .where(eq(schema.componentChatMessages.componentHash, hash));
  } catch (e) {
    console.warn(`[compile] component chat cleanup failed for ${hash}:`, e);
  }
}

/**
 * Rewrite customRegistry.generated.ts to contain one import line per
 * `custom/<hash>/index.tsx` present on disk. Idempotent - safe to call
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
 * AUTO-GENERATED - do not edit by hand.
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
