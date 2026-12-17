// Recreates the reference pictures for the effect tests by running the original
// app's own shaders in a browser. Only reads the original. Needs Bun, Google
// Chrome and FFmpeg:
//
//   bun tools/generate-effect-fixtures.ts
//
// The cases must be in the same order as in crates/ave-render/tests/effects.rs.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { $ } from "bun";

const original = resolve(import.meta.dir, "../../ai-video-editor");
const fixtures = resolve(import.meta.dir, "../crates/ave-render/tests/fixtures");
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const [width, height] = [128, 72];

const cases = [
  [{ ccEnabled: 1, ccExposure: 0.2, ccContrast: 0.3, ccSaturation: -0.4, ccTemperature: 0.5, ccTint: -0.6, ccVignette: 0.7 }, 0.51],
  [{ lookPreset: "tealOrange" }, 0.51],
  [{ lookPreset: "vintage" }, 0.51],
  [{ lookPreset: "faded", lookStrength: 0.6 }, 0.51],
  [{ lookPreset: "bwContrast" }, 0.51],
  [{ lookPreset: "cinematic" }, 0.51],
  [{ duotoneEnabled: 1, duotoneShadow: "#1a1446", duotoneHighlight: "#ff6b35" }, 0.51],
  [{ posterizeLevels: 4 }, 0.51],
  [{ halftoneEnabled: 1, halftoneSize: 1 }, 0.51],
  [{ regionEnabled: 1, regionMode: "pixelate", regionX: 10, regionY: 20, regionWidth: 50, regionHeight: 60, regionAmount: 0.1 }, 0.51],
  [{ regionEnabled: 1, regionMode: "blur", regionX: 10, regionY: 20, regionWidth: 50, regionHeight: 60, regionAmount: 0.1 }, 0.51],
  [{ compressionEnabled: 1, compressionAmount: 0.6, compressionBlockSize: 1 }, 0.51],
  [{ glitchEnabled: 1, glitchAmount: 0.8, glitchBlocks: 0.9 }, 0.51],
  [{ glitchEnabled: 1, glitchAmount: 0.8, glitchBlocks: 0.9 }, 1.31],
  [{ chromaticAberration: 1, chromaticAberrationAngle: 30 }, 0.51],
  [{ vhsEnabled: 1, vhsGrain: 0.5, vhsBleed: 0.5, vhsTracking: 0.8 }, 2.01],
  [{ filmEnabled: 1, filmSepia: 0.7, filmScratches: 1, filmFlicker: 0.4, filmJitter: 1 }, 0.51],
  [{ crtEnabled: 1 }, 0.51],
  [{ motionShake: 1, motionShakeSpeed: 0.5, motionPulse: 1, motionPulseRate: 2 }, 0.61],
  [{ letterboxRatio: 2.35 }, 0.51],
  [{ letterboxRatio: 1 }, 0.51],
  // Partway through fading in: the first blends, the second gets weaker.
  [{ duotoneEnabled: 1, duotoneShadow: "#1a1446", duotoneHighlight: "#ff6b35" }, 0.51, 0.25],
  [{ chromaticAberration: 1, chromaticAberrationAngle: 30 }, 0.51, 0.5],
  // All in one, to check the order.
  [{ lookPreset: "vintage", posterizeLevels: 5, letterboxRatio: 2.35, motionShake: 1, motionPulse: 0 }, 0.61],
];

const work = mkdtempSync(join(tmpdir(), "effects-"));
// Chrome may still be writing its profile for a moment.
process.on("exit", () => rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
const raw = join(work, "input.rgba");
await $`ffmpeg -nostdin -y -v error -f lavfi -i testsrc2=s=${width}x${height}:r=10:d=1 -frames:v 1 -pix_fmt rgba -f rawvideo ${raw}`;
const input = Buffer.from(await Bun.file(raw).arrayBuffer());

writeFileSync(join(work, "page.ts"), `
import { createGlPipeline } from "${original}/client/src/lib/effects/glPipeline";
import { resolveClipEffects } from "${original}/client/src/lib/effects/registry";
const bytes = Uint8ClampedArray.from(atob("${input.toString("base64")}"), (c) => c.charCodeAt(0));
const picture = new ImageData(bytes, ${width}, ${height});
const pipeline = createGlPipeline(document.createElement("canvas"));
pipeline.resize(${width}, ${height});
const out: string[] = [];
for (const [fields, time, strength] of ${JSON.stringify(cases)} as any[]) {
  const ids = resolveClipEffects(fields).map((e) => e.def.id);
  const envelopes = strength ? Object.fromEntries(ids.map((id) => [id, strength])) : undefined;
  pipeline.render(picture, resolveClipEffects(fields, envelopes).map((e) => e.pass), { time });
  const pixels = new Uint8Array(${width * height * 4});
  pipeline.gl.readPixels(0, 0, ${width}, ${height}, pipeline.gl.RGBA, pipeline.gl.UNSIGNED_BYTE, pixels);
  for (let y = ${height} - 1; y >= 0; y--) {
    let row = "";
    for (const b of pixels.subarray(y * ${width * 4}, (y + 1) * ${width * 4})) row += String.fromCharCode(b);
    out.push(btoa(row));
  }
}
document.body.textContent = out.join("\\n");
`);
// The original finds its shared code through a path alias.
const built = await Bun.build({
  entrypoints: [join(work, "page.ts")],
  plugins: [{
    name: "shared",
    setup(build) {
      build.onResolve({ filter: /^infographics\// }, (a) => ({ path: join(original, `${a.path}.ts`) }));
    },
  }],
});
if (!built.success) throw new AggregateError(built.logs);
writeFileSync(join(work, "page.html"), `<body></body><script>${await built.outputs[0].text()}</script>`);
const dom = await $`${chrome} --headless=new --user-data-dir=${join(work, "profile")} --no-first-run --use-angle=metal --dump-dom ${`file://${work}/page.html`}`.quiet().text();
const rows = /<body>([\s\S]*?)<\/body>/.exec(dom)![1].replace(/<script>[\s\S]*/, "").trim().split("\n");
if (rows.length !== cases.length * height) throw new Error(`Got ${rows.length} rows. ${dom.slice(0, 500)}`);

// The untouched picture first, then one frame for each case.
const all = Buffer.concat([input, ...rows.map((r) => Buffer.from(r, "base64"))]);
await Bun.write(join(work, "all.rgba"), all);
await $`ffmpeg -nostdin -y -v error -f rawvideo -pix_fmt rgba -s ${width}x${height} -r 10 -i ${join(work, "all.rgba")} -pix_fmt bgr0 -c:v ffv1 -level 3 -g 1 ${join(fixtures, "effects.mkv")}`;

// The green screen follows the original's export, which uses FFmpeg.
const tags = ["-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_range", "tv", "-color_primaries", "bt709", "-color_trc", "bt709"];
const screen = `gradients=s=${width}x${height}:r=10:d=1:c0=0x00ff00:c1=0x20a040:c2=0xd0a080:c3=0x3040c0:n=4:seed=3:speed=0.00001`;
await $`ffmpeg -nostdin -y -v error -f lavfi -i ${screen} -vf scale=out_color_matrix=bt709:out_range=tv -frames:v 1 ${tags} -c:v ffv1 ${join(fixtures, "screen.mkv")}`;
// Only its transparency: FFmpeg's own way of laying it over something rounds a lot.
await $`ffmpeg -nostdin -y -v error -i ${join(fixtures, "screen.mkv")} -vf ${"format=yuva420p,chromakey=color=0x00ff00:similarity=0.15:blend=0.1,alphaextract,format=gray"} -frames:v 1 -f rawvideo ${join(fixtures, "keyed.gray")}`;
// White that is half transparent.
await $`ffmpeg -nostdin -y -v error -f lavfi -i ${`color=white:s=${width}x${height}:r=10`} -vf ${"format=bgra,colorchannelmixer=aa=0.5"} -frames:v 1 -c:v ffv1 ${join(fixtures, "half.mkv")}`;
console.log("Wrote", cases.length, "cases");
