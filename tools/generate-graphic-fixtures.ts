// Recreates the reference pictures for the graphics tests by drawing the
// original app's own components in a browser. Only reads the original. Needs
// macOS for its fonts, Bun, and Google Chrome:
//
//   bun tools/generate-graphic-fixtures.ts
//
// The cases are in crates/ave-graphics/tests/fixtures/graphics.json.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { $ } from "bun";

const original = resolve(import.meta.dir, "../../ai-video-editor");
const fixtures = resolve(import.meta.dir, "../crates/ave-graphics/tests/fixtures");
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const [width, height] = [640, 360];
const cases = await Bun.file(join(fixtures, "graphics.json")).json();
// Whole numbers of frames for every delay in the original.
const rate = 100;

const work = mkdtempSync(join(tmpdir(), "graphics-"));
// Chrome may still be writing its profile for a moment.
process.on("exit", () => rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const remotion = Bun.resolveSync("remotion", join(original, "infographics"));
// The real movements, with a clock of our own.
writeFileSync(join(work, "remotion.tsx"), `
import React from "react";
export { interpolate, spring } from ${JSON.stringify(remotion)};
const clock = { frame: 0 };
export const setFrame = (frame: number) => { clock.frame = frame; };
export const useCurrentFrame = () => clock.frame;
export const useVideoConfig = () => ({ fps: ${rate}, durationInFrames: ${rate * 4}, width: ${width}, height: ${height} });
export const AbsoluteFill = ({ style, children }: any) => (
  <div style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, width: "100%", height: "100%", display: "flex", flexDirection: "column", ...style }}>{children}</div>
);
export const Img = (props: any) => <img {...props} />;
`);
writeFileSync(join(work, "page.tsx"), `
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { setFrame } from "remotion";
import { SCHEMAS } from "${original}/infographics/schemas";
import { BUILTIN_REGISTRY } from "${original}/infographics/builtinRegistry";
const samples = Array.from({ length: 120 }, (_, i) => 0.3 + 0.6 * Math.abs(Math.sin(i * 0.4)));
const drawn = ${JSON.stringify(cases)}.map(([id, time, given]: any) => {
  setFrame(Math.round(time * ${rate}));
  const extra = id === "audiogram.bars" ? { samples } : {};
  const Component = (BUILTIN_REGISTRY as any)[id];
  const props = (SCHEMAS as any)[id].parse({ ...extra, ...given });
  return renderToStaticMarkup(<div className="case" id={id}><Component {...props} /></div>);
});
console.log(drawn.join("\\n"));
`);
const built = await Bun.build({
  entrypoints: [join(work, "page.tsx")],
  target: "bun",
  plugins: [{
    name: "stand-ins",
    setup(build) {
      build.onResolve({ filter: /^remotion$/ }, () => ({ path: join(work, "remotion.tsx") }));
      build.onResolve({ filter: /^(react|react-dom|react\/.*|react-dom\/.*)$/ }, (a) => ({ path: Bun.resolveSync(a.path, join(original, "infographics")) }));
    },
  }],
});
if (!built.success) throw new AggregateError(built.logs);
writeFileSync(join(work, "page.js"), await built.outputs[0].text());
const html = await $`bun ${join(work, "page.js")}`.text();
writeFileSync(join(work, "page.html"), `<!doctype html><meta charset="utf-8"><style>
* { box-sizing: border-box; }
/* Without the extra weight macOS gives letters. */
body { margin: 0; -webkit-font-smoothing: antialiased; }
.case { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; }
/* What the original meant: its line and half of its dots were lost. */
[id="list.timeline"] > div { flex-direction: row !important; }
</style>${html}`);
const picture = join(fixtures, "graphics.png");
await $`${chrome} --headless=new --user-data-dir=${join(work, "profile")} --no-first-run --force-device-scale-factor=1 --hide-scrollbars --default-background-color=00000000 --window-size=${width},${height * cases.length} --screenshot=${picture} ${`file://${work}/page.html`}`.quiet();
console.log("Drew", cases.length, "cases");
