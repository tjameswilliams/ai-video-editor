import * as esbuild from "esbuild";
import { cpSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

// Copy pdfjs-dist worker file into electron/dist so it can be found at runtime
// (pdfjs does a dynamic import("./pdf.worker.mjs") which must resolve from the output dir)
mkdirSync(resolve(root, "electron/dist"), { recursive: true });
cpSync(
  resolve(root, "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"),
  resolve(root, "electron/dist/pdf.worker.mjs"),
);

// Bundle the Electron main process (main.ts + all server code) into a single file.
// External: electron (provided by runtime), better-sqlite3 (native module), node builtins.
await esbuild.build({
  entryPoints: ["electron/main.ts"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: "electron/dist/main.mjs",
  sourcemap: true,
  external: [
    "electron",
    "better-sqlite3",
    "ffmpeg-static",
    "ffprobe-static",
    "@napi-rs/canvas",
    // esbuild ships its parser as a native binary that the JS API locates
    // via a relative path from the API source. Bundling it breaks that
    // path resolution and any transformSync/transform call hangs or
    // throws at runtime — used by codegen/validate.ts.
    "esbuild",
    // bun:sqlite is only imported conditionally under Bun — never reached in Node
    "bun:sqlite",
    "drizzle-orm/bun-sqlite",
    "drizzle-orm/bun-sqlite/migrator",
    // Remotion and its transitive rspack/Chromium deps contain native .node
    // bindings + binary blobs that esbuild can't inline. They must be loaded
    // from node_modules at runtime.
    "remotion",
    "@remotion/bundler",
    "@remotion/renderer",
    "@remotion/google-fonts",
    "@rspack/core",
    "@rspack/binding",
    "@rspack/binding-darwin-arm64",
    "@rspack/binding-darwin-x64",
    "@rspack/binding-linux-x64-gnu",
    "@rspack/binding-linux-arm64-gnu",
    "@rspack/binding-win32-x64-msvc",
    "@rspack/binding-win32-arm64-msvc",
    "puppeteer-core",
    // jsdom reads its default-stylesheet.css via a path relative to its own
    // source file; bundling breaks that resolution. @mozilla/readability pulls
    // in jsdom types only but keep them together to be safe.
    "jsdom",
    "@mozilla/readability",
  ],
  banner: {
    // Provide __dirname and __filename for ESM compatibility, and require() for native modules
    js: `
import { fileURLToPath as __fileURLToPath } from "url";
import { dirname as __pathDirname } from "path";
import { createRequire as __createRequire } from "module";
const __filename = __fileURLToPath(import.meta.url);
const __dirname = __pathDirname(__filename);
const require = __createRequire(import.meta.url);
    `.trim(),
  },
});

// Bundle the preload script separately as CJS
await esbuild.build({
  entryPoints: ["electron/preload.cjs"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  outfile: "electron/dist/preload.cjs",
  sourcemap: true,
  external: ["electron"],
});

console.log("Electron build complete.");
