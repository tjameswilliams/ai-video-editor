/**
 * Build a clean packaging staging tree at build/pack-staging/.
 *
 * Why staging exists: the repo's node_modules is a Bun symlink store
 * (node_modules/react -> .bun/react@x/...), which electron-builder copies
 * unreliably. Packaging instead runs against a staging dir whose
 * node_modules is a flat, production-only npm install of exactly the
 * packages the bundled server can't inline (native modules, Remotion,
 * runtime-bundled infographics deps). scripts/package-mac.sh drives the
 * full pipeline; this script only assembles files.
 *
 * Also stages Chrome Headless Shell (downloading via Remotion if needed)
 * into build/chrome-headless-shell, which electron-builder.yml ships as an
 * extraResource.
 */

import { cpSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "fs";
import { resolve, dirname, relative, sep } from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const staging = resolve(root, "build", "pack-staging");

// Everything marked `external` in scripts/build-electron.mjs that is a real
// npm package, plus the packages the infographics tree imports at runtime
// bundling time (rspack resolves them through node_modules next to the
// workspace: react, remotion, prism-react-renderer, zod).
const RUNTIME_DEPS = [
  "better-sqlite3",
  "@napi-rs/canvas",
  "esbuild",
  "remotion",
  "@remotion/bundler",
  "@remotion/renderer",
  "@remotion/google-fonts",
  "jsdom",
  "@mozilla/readability",
  "react",
  "react-dom",
  "prism-react-renderer",
  "zod",
  // Not shipped inside node_modules (excluded in electron-builder.yml files),
  // but their postinstall downloads the binaries that extraResources copies.
  "ffmpeg-static",
  "ffprobe-static",
];

function installedVersion(pkg) {
  const p = require(`${pkg}/package.json`);
  return p.version;
}

console.log("[stage-pack] assembling", staging);
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });

// --- package.json: runtime deps pinned to the exact versions in the dev tree
const repoPkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const deps = {};
for (const d of RUNTIME_DEPS) {
  deps[d] = installedVersion(d);
}
writeFileSync(
  resolve(staging, "package.json"),
  JSON.stringify(
    {
      name: repoPkg.name,
      version: repoPkg.version,
      private: true,
      type: "module",
      main: "electron/dist/main.mjs",
      dependencies: deps,
    },
    null,
    2,
  ),
);

// --- app files
for (const dir of ["electron/dist", "client/dist", "drizzle"]) {
  const src = resolve(root, dir);
  if (!existsSync(src)) {
    console.error(`[stage-pack] missing ${dir} - run the build first (package-mac.sh does this)`);
    process.exit(1);
  }
  cpSync(src, resolve(staging, dir), { recursive: true });
}

// infographics: prune authored components, caches, and the workspace symlink.
const infographicsSrc = resolve(root, "infographics");
cpSync(infographicsSrc, resolve(staging, "infographics"), {
  recursive: true,
  filter: (s) => {
    const top = relative(infographicsSrc, s).split(sep)[0];
    return top !== "custom" && top !== ".scope-cache" && top !== "node_modules";
  },
});
// Ship a self-consistent empty registry - the dev tree's generated registry
// imports ./custom/<hash> files that are deliberately not shipped.
writeFileSync(
  resolve(staging, "infographics", "customRegistry.generated.ts"),
  `/**
 * AUTO-GENERATED - do not edit by hand.
 * Shipped empty; rewritten at runtime against the userData workspace.
 */

import type { ComponentType } from "react";
export const CUSTOM_REGISTRY: Record<string, ComponentType<Record<string, unknown>>> = {};
`,
);

// --- build resources (icons, entitlements) + electron-builder config
mkdirSync(resolve(staging, "build"), { recursive: true });
for (const f of ["icon.png", "icon.icns", "entitlements.mac.plist"]) {
  const src = resolve(root, "build", f);
  if (existsSync(src)) cpSync(src, resolve(staging, "build", f));
}
cpSync(resolve(root, "electron-builder.yml"), resolve(staging, "electron-builder.yml"));

// --- Chrome Headless Shell
const platformDir =
  process.platform === "darwin"
    ? process.arch === "arm64"
      ? "mac-arm64"
      : "mac-x64"
    : process.platform === "linux"
      ? process.arch === "arm64"
        ? "linux-arm64"
        : "linux64"
      : "win64";
const chromeCache = resolve(
  root,
  "node_modules",
  ".remotion",
  "chrome-headless-shell",
  platformDir,
  `chrome-headless-shell-${platformDir}`,
);
if (!existsSync(chromeCache)) {
  console.log("[stage-pack] Chrome Headless Shell not cached - downloading via Remotion...");
  const { ensureBrowser } = await import("@remotion/renderer");
  await ensureBrowser();
}
if (!existsSync(chromeCache)) {
  console.error(`[stage-pack] Chrome Headless Shell still missing at ${chromeCache}`);
  process.exit(1);
}
cpSync(chromeCache, resolve(staging, "build", "chrome-headless-shell"), { recursive: true });
// Chromium's lowercase resources/ dir trips codesign's legacy-bundle
// detection on case-insensitive macOS ("In subcomponent: ...pak" errors for
// the whole directory). It only contains an accessibility helper extension
// (reading-mode gdocs) that headless rendering never loads - drop it so the
// binary signs as a plain file.
rmSync(resolve(staging, "build", "chrome-headless-shell", "resources"), {
  recursive: true,
  force: true,
});

console.log("[stage-pack] done");
