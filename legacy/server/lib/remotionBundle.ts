/**
 * Remotion bundle cache, scope-aware.
 *
 * @remotion/bundler.bundle() runs esbuild over the entry's import graph,
 * which for the global Composition.tsx pulls in every custom.<hash> on
 * disk via customRegistry.generated.ts. With 100+ authored components
 * each pulling in react + remotion + spring/interpolate, that bundle
 * can take 30s+ - and we used to invalidate the cache after every
 * authoring step, paying the full rebuild for a smoke render of one new
 * file.
 *
 * Solution: bundle by *scope*. Smoke render asks for just the new
 * componentId; export asks for the union of components used by the
 * project. Each scope hashes to its own cache slot, so projects that
 * share a footprint hit the cache, and the global "everything on disk"
 * bundle is only built when something actually needs it (legacy callers).
 */

import { resolve, dirname, join } from "path";
import { existsSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { fileURLToPath } from "url";
import { createHash } from "crypto";
import { customComponentSourceHash } from "./codegen/compile";

export interface BundleScope {
  /**
   * `custom.<hash>` ids to include. Omit (or pass undefined) to fall
   * back to the legacy global behavior - every custom on disk via
   * Composition.tsx.
   */
  customComponentIds?: string[];
  /**
   * Whether to include the built-in components (text.basic, etc.).
   * Defaults to true. Smoke render of a single custom can set false to
   * bundle only react + remotion + the one component.
   */
  includeBuiltins?: boolean;
}

const bundleCache = new Map<string, Promise<string>>();

/**
 * Locate infographics/Composition.tsx in both dev (source tree) and packaged
 * Electron (asar resources). The env var gives an explicit override for
 * unusual layouts (e.g. monorepo consumers).
 */
function resolveEntry(): string {
  if (process.env.INFOGRAPHICS_ENTRY) return process.env.INFOGRAPHICS_ENTRY;

  const candidates: string[] = [];

  // Writable workspace (packaged Electron seeds one in userData and points
  // INFOGRAPHICS_DIR at it) - its Composition.tsx sees the user's custom
  // components via the workspace-local generated registry.
  if (process.env.INFOGRAPHICS_DIR) {
    candidates.push(resolve(process.env.INFOGRAPHICS_DIR, "Composition.tsx"));
  }

  // Dev: server/lib/remotionBundle.ts → ../../infographics/Composition.tsx
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    candidates.push(resolve(here, "..", "..", "infographics", "Composition.tsx"));
  } catch {
    // fileURLToPath may fail in some bundled contexts.
  }

  // Fallback: resolve from CWD (Hono server default) and Electron app path.
  candidates.push(resolve(process.cwd(), "infographics", "Composition.tsx"));

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  // Last-ditch: return the CWD-relative path so the error message is informative.
  return resolve(process.cwd(), "infographics", "Composition.tsx");
}

/**
 * Resolve infographics/ root for picking up custom/<hash>/index.tsx files
 * when writing a scoped entry. Mirrors codegen/compile.ts.
 */
function infographicsRoot(): string {
  if (process.env.INFOGRAPHICS_DIR) return process.env.INFOGRAPHICS_DIR;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Dev (server/lib/*) and packaged Electron (electron/dist/main.mjs, where
    // esbuild flattening makes import.meta.url the bundle itself) both sit
    // two levels below the root that contains infographics/.
    resolve(here, "..", "..", "infographics"),
    resolve(here, "..", "..", "..", "infographics"),
    resolve(process.cwd(), "infographics"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[candidates.length - 1];
}

function isGlobalScope(scope?: BundleScope): boolean {
  if (!scope) return true;
  if (scope.customComponentIds === undefined && scope.includeBuiltins !== false) {
    return true;
  }
  return false;
}

function scopeKey(scope?: BundleScope): string {
  if (isGlobalScope(scope)) return "global";
  const ids = (scope!.customComponentIds ?? []).slice().sort();
  const builtins = scope!.includeBuiltins !== false;
  // Fold each component's current on-disk source hash into the key - an
  // in-place edit of any included custom changes its source hash, which
  // changes this key, which forces a fresh esbuild instead of reusing the
  // pre-edit bundle. Same reasoning as the render cache (see hashOverlay
  // in remotionRender.ts).
  const fingerprint = ids
    .map((id) => `${id}@${customComponentSourceHash(id) ?? "missing"}`)
    .join(",");
  const idHash = createHash("sha256").update(fingerprint).digest("hex").slice(0, 16);
  return `scoped:builtins=${builtins}:ids=${idHash}:n=${ids.length}`;
}

export async function getRemotionBundle(scope?: BundleScope): Promise<string> {
  const key = scopeKey(scope);
  if (!bundleCache.has(key)) {
    bundleCache.set(
      key,
      buildBundle(scope, key).catch((err) => {
        bundleCache.delete(key);
        console.error(`[remotion-bundle:${key}] FAILED: ${(err as Error).message}`);
        throw err;
      }),
    );
  }
  return bundleCache.get(key)!;
}

/**
 * Drop one or all cached serveUrls.
 *
 *   - No args: clear everything. Used after compileCustomComponent rewrites
 *     customRegistry.generated.ts so the legacy global bundle, if anyone
 *     asks for it next, picks up the new component.
 *   - With a scope: drop just that one slot. (Currently unused; kept for
 *     symmetry.)
 */
export function invalidateBundle(scope?: BundleScope): void {
  if (!scope) {
    bundleCache.clear();
    return;
  }
  bundleCache.delete(scopeKey(scope));
}

async function buildBundle(scope: BundleScope | undefined, key: string): Promise<string> {
  const { bundle } = await import("@remotion/bundler");

  if (isGlobalScope(scope)) {
    const entry = resolveEntry();
    const t0 = Date.now();
    console.log(`[remotion-bundle:${key}] starting bundle entry=${entry}`);
    const url = await bundle({ entryPoint: entry });
    console.log(`[remotion-bundle:${key}] ready in ${Date.now() - t0}ms url=${url}`);
    return url;
  }

  const customIds = scope?.customComponentIds ?? [];
  const includeBuiltins = scope?.includeBuiltins !== false;

  const root = infographicsRoot();
  // Crucial: the scoped entry must sit *inside* the infographics tree so
  // esbuild (inside @remotion/bundler) resolves `react`, `remotion`, etc.
  // through the project's node_modules. An entry in /tmp walks up to /
  // and finds nothing, which causes every bundle to fail and every
  // overlay render to fall through to the canvas path - the exact
  // symptom where "custom infographics stopped exporting".
  const scopeHash = createHash("sha256")
    .update(JSON.stringify({ customIds: customIds.slice().sort(), includeBuiltins }))
    .digest("hex")
    .slice(0, 16);
  const scopeDir = join(root, ".scope-cache", scopeHash);
  await mkdir(scopeDir, { recursive: true });
  const entryPath = join(scopeDir, "entry.tsx");
  const source = renderScopedEntry({ root, customIds, includeBuiltins });
  await writeFile(entryPath, source, "utf8");

  const t0 = Date.now();
  console.log(
    `[remotion-bundle:${key}] starting bundle scoped customs=${customIds.length} builtins=${includeBuiltins} entry=${entryPath}`,
  );
  const url = await bundle({ entryPoint: entryPath });
  console.log(`[remotion-bundle:${key}] ready in ${Date.now() - t0}ms url=${url}`);
  return url;
}

/**
 * Generate a self-contained Remotion entry that registers exactly one
 * Composition (id="Infographic") with the same input-prop shape as the
 * production Composition.tsx, but whose registry only contains the
 * caller-requested components.
 *
 * The shape match matters: existing render code calls
 * `selectComposition({ id: "Infographic", inputProps: { component, props } })`
 * and that contract has to keep working when the caller swaps a scoped
 * serveUrl in for the global one.
 */
function renderScopedEntry(opts: {
  root: string;
  customIds: string[];
  includeBuiltins: boolean;
}): string {
  const builtinImport = opts.includeBuiltins
    ? `import { BUILTIN_REGISTRY } from ${JSON.stringify(join(opts.root, "builtinRegistry"))};`
    : "";

  const apiOriginImport = `import { ensureApiOriginBase } from ${JSON.stringify(join(opts.root, "apiOriginBase"))};`;

  const customImports = opts.customIds
    .map((id, i) => {
      const hash = id.replace(/^custom\./, "");
      const importPath = join(opts.root, "custom", hash, "index").replace(/\\/g, "/");
      return `import c_${i} from ${JSON.stringify(importPath)};`;
    })
    .join("\n");

  const customEntries = opts.customIds
    .map((id, i) => `  ${JSON.stringify(id)}: c_${i},`)
    .join("\n");

  return `import React from "react";
import { AbsoluteFill, Composition, registerRoot } from "remotion";
${apiOriginImport}
${builtinImport}
${customImports}

const REGISTRY: Record<string, React.ComponentType<any>> = {
${opts.includeBuiltins ? "  ...BUILTIN_REGISTRY," : ""}
${customEntries}
};

const InfographicFrame: React.FC<Record<string, unknown>> = (raw) => {
  ensureApiOriginBase(raw.apiOrigin as string | undefined);
  const component = (raw.component as string) ?? "";
  const props = (raw.props as Record<string, unknown>) ?? {};
  const Comp = REGISTRY[component];
  if (!Comp) {
    return (
      <AbsoluteFill style={{ background: "rgba(255,0,0,0.25)", color: "#fff", fontFamily: "monospace", fontSize: 20, display: "flex", alignItems: "center", justifyContent: "center" }}>
        Unknown infographic component: {component}
      </AbsoluteFill>
    );
  }
  return <Comp {...props} />;
};

const Root: React.FC = () => (
  <Composition
    id="Infographic"
    component={InfographicFrame}
    durationInFrames={60}
    fps={30}
    width={1920}
    height={1080}
    defaultProps={{ component: "", props: {} }}
  />
);

registerRoot(Root);
`;
}
