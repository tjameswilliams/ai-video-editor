/**
 * The extended effect set: color correction, named looks, region blur and
 * pixelate, glitch, old film, duotone, posterize, halftone, camera shake and
 * zoom pulse, and letterbox bars. All opaque, so all bake for export.
 *
 * Everything time-based samples `u_time` through the prelude's frameSeed(),
 * never wall-clock time, so preview and bake stay identical (see glPipeline).
 */

import { LOOK_PRESETS } from "infographics/clipEffects";
import { clamp01, clampRange, hexToRgb01, type EffectDef } from "./defs";

// ---------------------------------------------------------------------------
// Color correction
// ---------------------------------------------------------------------------

export interface ColorCorrectionParams {
  exposure: number; contrast: number; saturation: number; temperature: number; tint: number; vignette: number;
}

export const colorCorrection: EffectDef<ColorCorrectionParams> = {
  id: "colorCorrection",
  label: "Color correction",
  producesAlpha: false,
  fragmentSource: `
uniform float u_exposure, u_contrast, u_saturation, u_temperature, u_tint, u_vignette;
void main() {
  vec4 c = texture(u_tex, v_uv);
  vec3 col = c.rgb * exp2(u_exposure * 2.0);
  col = (col - 0.5) * (1.0 + u_contrast) + 0.5;
  col = mix(vec3(luma(col)), col, 1.0 + u_saturation);
  col += vec3(u_temperature * 0.10, 0.0, -u_temperature * 0.10);
  col += vec3(u_tint * 0.05, -u_tint * 0.05, u_tint * 0.05);
  vec2 d = v_uv - 0.5;
  col *= 1.0 - u_vignette * 1.4 * dot(d, d);
  outColor = vec4(clamp(col, 0.0, 1.0), c.a);
}
`,
  paramsFromClip: (f) => {
    if (!f.ccEnabled) return null;
    const s = (v: number | null | undefined) => clampRange(v ?? 0, -1, 1);
    return {
      exposure: s(f.ccExposure), contrast: s(f.ccContrast), saturation: s(f.ccSaturation),
      temperature: s(f.ccTemperature), tint: s(f.ccTint), vignette: clamp01(f.ccVignette ?? 0),
    };
  },
  setUniforms: (gl, u, p) => {
    gl.uniform1f(u("u_exposure"), p.exposure);
    gl.uniform1f(u("u_contrast"), p.contrast);
    gl.uniform1f(u("u_saturation"), p.saturation);
    gl.uniform1f(u("u_temperature"), p.temperature);
    gl.uniform1f(u("u_tint"), p.tint);
    gl.uniform1f(u("u_vignette"), p.vignette);
  },
};

// ---------------------------------------------------------------------------
// Named looks. Each preset is a small tone map; strength mixes it in.
// ---------------------------------------------------------------------------

export interface LookParams { preset: number; strength: number }

export const look: EffectDef<LookParams> = {
  id: "look",
  label: "Look",
  producesAlpha: false,
  fragmentSource: `
uniform int u_preset;
uniform float u_strength;
vec3 grade(vec3 c) {
  float l = luma(c);
  if (u_preset == 1) { // teal & orange
    vec3 t = mix(c * vec3(0.85, 1.0, 1.15), c * vec3(1.15, 1.0, 0.8), smoothstep(0.25, 0.75, l));
    return (t - 0.5) * 1.1 + 0.5;
  }
  if (u_preset == 2) { // vintage: warm, lifted, less saturated
    vec3 t = mix(vec3(l), c, 0.75) * vec3(1.1, 1.0, 0.85);
    return t * 0.9 + 0.06;
  }
  if (u_preset == 3) { // faded film: lifted blacks, soft
    return mix(vec3(l), c, 0.85) * 0.85 + 0.10;
  }
  if (u_preset == 4) { // b&w contrast
    return vec3((l - 0.5) * 1.4 + 0.5);
  }
  if (u_preset == 5) { // cinematic: crushed contrast, cool shadows
    vec3 t = (c - 0.5) * 1.2 + 0.5;
    return t + vec3(-0.03, 0.0, 0.06) * (1.0 - l);
  }
  return c;
}
void main() {
  vec4 c = texture(u_tex, v_uv);
  outColor = vec4(mix(c.rgb, clamp(grade(c.rgb), 0.0, 1.0), u_strength), c.a);
}
`,
  paramsFromClip: (f) => {
    const idx = LOOK_PRESETS.findIndex((p) => p.id === f.lookPreset);
    if (idx < 0) return null;
    return { preset: idx + 1, strength: clamp01(f.lookStrength ?? 1) };
  },
  setUniforms: (gl, u, p) => {
    gl.uniform1i(u("u_preset"), p.preset);
    gl.uniform1f(u("u_strength"), p.strength);
  },
};

// ---------------------------------------------------------------------------
// Region blur / pixelate. The rect is stored in % of the frame from the top
// left; the shader gets it in uv space (y up).
// ---------------------------------------------------------------------------

export interface RegionParams {
  mode: "blur" | "pixelate"; x: number; y: number; width: number; height: number; amount: number;
}

export const region: EffectDef<RegionParams> = {
  id: "region",
  label: "Region blur / pixelate",
  producesAlpha: false,
  fragmentSource: `
uniform vec4 u_rect;   // x0, y0, x1, y1 in uv
uniform float u_amount;
uniform int u_mode;    // 0 blur, 1 pixelate
void main() {
  vec4 c = texture(u_tex, v_uv);
  if (v_uv.x < u_rect.x || v_uv.x > u_rect.z || v_uv.y < u_rect.y || v_uv.y > u_rect.w) {
    outColor = c;
    return;
  }
  float cell = mix(4.0, 40.0, u_amount);
  vec2 cellUv = (floor(v_uv * u_resolution / cell) + 0.5) * cell / u_resolution;
  if (u_mode == 1) {
    outColor = vec4(texture(u_tex, cellUv).rgb, c.a);
    return;
  }
  // Blur: average the pixelated grid over its neighbours, which gives a wide,
  // cheap blur that hides text at any amount.
  vec3 sum = vec3(0.0);
  for (int i = -2; i <= 2; i++) {
    for (int j = -2; j <= 2; j++) {
      sum += texture(u_tex, cellUv + vec2(float(i), float(j)) * cell * 0.5 / u_resolution).rgb;
    }
  }
  outColor = vec4(sum / 25.0, c.a);
}
`,
  paramsFromClip: (f) => {
    if (!f.regionEnabled) return null;
    return {
      mode: f.regionMode === "blur" ? "blur" : "pixelate",
      x: clampRange(f.regionX ?? 35, -100, 200), y: clampRange(f.regionY ?? 35, -100, 200),
      width: clampRange(f.regionWidth ?? 30, 0, 300), height: clampRange(f.regionHeight ?? 30, 0, 300),
      amount: clamp01(f.regionAmount ?? 0.6),
    };
  },
  setUniforms: (gl, u, p) => {
    const x0 = p.x / 100, x1 = (p.x + p.width) / 100;
    const y1 = 1 - p.y / 100, y0 = 1 - (p.y + p.height) / 100;
    gl.uniform4f(u("u_rect"), x0, y0, x1, y1);
    gl.uniform1f(u("u_amount"), p.amount);
    gl.uniform1i(u("u_mode"), p.mode === "pixelate" ? 1 : 0);
  },
};

// ---------------------------------------------------------------------------
// Glitch: intermittent bursts of slice displacement, block corruption and
// RGB split.
// ---------------------------------------------------------------------------

export interface GlitchParams { amount: number; blocks: number }

export const glitch: EffectDef<GlitchParams> = {
  id: "glitch",
  label: "Glitch",
  producesAlpha: false,
  fragmentSource: `
uniform float u_amount, u_blocks;
void main() {
  float seed = frameSeed();
  vec2 uv = v_uv;
  // Bursts: most frames are clean, more of them glitch as amount rises.
  float burst = step(1.0 - (0.15 + 0.6 * u_amount), hash21(vec2(seed, 5.0)));
  if (burst > 0.5) {
    float band = floor(uv.y * 24.0);
    float sliceOn = step(1.0 - 0.6 * u_amount, hash21(vec2(band, seed)));
    uv.x += (hash21(vec2(band, seed + 3.0)) - 0.5) * 0.25 * u_amount * sliceOn;
    vec2 cell = floor(uv * vec2(16.0, 9.0));
    if (hash21(cell + seed) > 1.0 - 0.2 * u_blocks) {
      uv += (vec2(hash21(cell + seed + 1.0), hash21(cell + seed + 2.0)) - 0.5) * 0.12 * u_blocks;
    }
  }
  float split = 0.012 * u_amount * (0.3 + burst);
  float r = texture(u_tex, uv + vec2(split, 0.0)).r;
  vec4 g = texture(u_tex, uv);
  float b = texture(u_tex, uv - vec2(split, 0.0)).b;
  outColor = vec4(r, g.g, b, g.a);
}
`,
  paramsFromClip: (f) => (f.glitchEnabled ? { amount: clamp01(f.glitchAmount ?? 0.5), blocks: clamp01(f.glitchBlocks ?? 0.5) } : null),
  scaleParams: (p, e) => ({ amount: p.amount * e, blocks: p.blocks * e }),
  setUniforms: (gl, u, p) => {
    gl.uniform1f(u("u_amount"), p.amount);
    gl.uniform1f(u("u_blocks"), p.blocks);
  },
};

// ---------------------------------------------------------------------------
// Old film: sepia, scratches and dust, flicker, gate weave, vignette.
// ---------------------------------------------------------------------------

export interface FilmParams { sepia: number; scratches: number; flicker: number; jitter: number }

export const film: EffectDef<FilmParams> = {
  id: "film",
  label: "Old film",
  producesAlpha: false,
  fragmentSource: `
uniform float u_sepia, u_scratches, u_flicker, u_jitter;
void main() {
  float seed = frameSeed();
  // Gate weave: the whole frame drifts a little each frame.
  vec2 uv = v_uv + (vec2(hash21(vec2(seed, 1.0)), hash21(vec2(seed, 2.0))) - 0.5) * 0.012 * u_jitter;
  vec4 c = texture(u_tex, uv);
  float l = luma(c.rgb);
  vec3 col = mix(c.rgb, vec3(l) * vec3(1.2, 1.0, 0.78), u_sepia);

  // Scratches: up to three vertical lines that live for a few frames.
  float sc = 0.0;
  for (int i = 0; i < 3; i++) {
    float life = floor(seed / 5.0) + float(i) * 13.0;
    float x = hash21(vec2(life, float(i)));
    float on = step(1.0 - 0.7 * u_scratches, hash21(vec2(life, float(i) + 7.0)));
    sc += on * (1.0 - smoothstep(0.0, 1.5 / u_resolution.x, abs(uv.x - x)));
  }
  col = mix(col, vec3(0.92), clamp(sc, 0.0, 1.0) * 0.8);
  // Dust specks.
  float dust = step(1.0 - 0.004 * u_scratches, hash21(floor(uv * u_resolution / 3.0) + seed));
  col = mix(col, vec3(0.08), dust);
  // Flicker and vignette.
  col *= 1.0 - u_flicker * 0.18 * hash21(vec2(seed, 4.0));
  vec2 d = v_uv - 0.5;
  col *= 1.0 - 0.7 * dot(d, d);
  outColor = vec4(clamp(col, 0.0, 1.0), c.a);
}
`,
  paramsFromClip: (f) => (f.filmEnabled ? {
    sepia: clamp01(f.filmSepia ?? 0.7), scratches: clamp01(f.filmScratches ?? 0.5),
    flicker: clamp01(f.filmFlicker ?? 0.4), jitter: clamp01(f.filmJitter ?? 0.3),
  } : null),
  setUniforms: (gl, u, p) => {
    gl.uniform1f(u("u_sepia"), p.sepia);
    gl.uniform1f(u("u_scratches"), p.scratches);
    gl.uniform1f(u("u_flicker"), p.flicker);
    gl.uniform1f(u("u_jitter"), p.jitter);
  },
};

// ---------------------------------------------------------------------------
// Duotone: luminance mapped between two colors.
// ---------------------------------------------------------------------------

export interface DuotoneParams { shadow: [number, number, number]; highlight: [number, number, number] }

export const duotone: EffectDef<DuotoneParams> = {
  id: "duotone",
  label: "Duotone",
  producesAlpha: false,
  fragmentSource: `
uniform vec3 u_shadow, u_highlight;
void main() {
  vec4 c = texture(u_tex, v_uv);
  outColor = vec4(mix(u_shadow, u_highlight, luma(c.rgb)), c.a);
}
`,
  paramsFromClip: (f) => (f.duotoneEnabled ? {
    shadow: hexToRgb01(f.duotoneShadow ?? "", [0.1, 0.08, 0.27]),
    highlight: hexToRgb01(f.duotoneHighlight ?? "", [1.0, 0.42, 0.21]),
  } : null),
  setUniforms: (gl, u, p) => {
    gl.uniform3f(u("u_shadow"), p.shadow[0], p.shadow[1], p.shadow[2]);
    gl.uniform3f(u("u_highlight"), p.highlight[0], p.highlight[1], p.highlight[2]);
  },
};

// ---------------------------------------------------------------------------
// Posterize: quantize each channel to N levels.
// ---------------------------------------------------------------------------

export interface PosterizeParams { levels: number }

export const posterize: EffectDef<PosterizeParams> = {
  id: "posterize",
  label: "Posterize",
  producesAlpha: false,
  fragmentSource: `
uniform float u_levels;
void main() {
  vec4 c = texture(u_tex, v_uv);
  float n = u_levels - 1.0;
  outColor = vec4(floor(c.rgb * n + 0.5) / n, c.a);
}
`,
  paramsFromClip: (f) => ((f.posterizeLevels ?? 0) >= 2 ? { levels: clampRange(Math.round(f.posterizeLevels ?? 0), 2, 16) } : null),
  setUniforms: (gl, u, p) => gl.uniform1f(u("u_levels"), p.levels),
};

// ---------------------------------------------------------------------------
// Halftone: a dot grid whose dot size follows darkness.
// ---------------------------------------------------------------------------

export interface HalftoneParams { size: number }

export const halftone: EffectDef<HalftoneParams> = {
  id: "halftone",
  label: "Halftone",
  producesAlpha: false,
  fragmentSource: `
uniform float u_cell; // pixels
void main() {
  vec4 c = texture(u_tex, v_uv);
  vec2 p = v_uv * u_resolution / u_cell;
  vec2 center = (floor(p) + 0.5) * u_cell / u_resolution;
  float l = luma(texture(u_tex, center).rgb);
  float radius = sqrt(1.0 - l) * 0.72;
  float dot = 1.0 - smoothstep(radius - 0.08, radius + 0.08, length(fract(p) - 0.5));
  outColor = vec4(mix(vec3(0.96), c.rgb * 0.7, dot), c.a);
}
`,
  paramsFromClip: (f) => (f.halftoneEnabled ? { size: clamp01(f.halftoneSize ?? 0.3) } : null),
  setUniforms: (gl, u, p) => {
    // Cell size scales with frame height so the pattern survives export scaling.
    const res = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const cell = Math.max(3, (res[3] / 90) * (0.5 + p.size * 1.5));
    gl.uniform1f(u("u_cell"), cell);
  },
};

// ---------------------------------------------------------------------------
// Motion: handheld camera shake and beat-style zoom pulse.
// ---------------------------------------------------------------------------

export interface MotionParams { shake: number; shakeSpeed: number; pulse: number; pulseRate: number }

export const motion: EffectDef<MotionParams> = {
  id: "motion",
  label: "Shake / pulse",
  producesAlpha: false,
  fragmentSource: `
uniform float u_shake, u_shakeSpeed, u_pulse, u_pulseRate;
void main() {
  float t = u_time;
  float f = mix(2.0, 14.0, u_shakeSpeed);
  vec2 off = vec2(sin(t * f * 1.3) + 0.5 * sin(t * f * 3.1), cos(t * f * 1.7) + 0.5 * sin(t * f * 2.3)) * 0.015 * u_shake;
  float rot = sin(t * f * 0.9) * 0.012 * u_shake;
  float beat = fract(t * u_pulseRate);
  float zoom = 1.0 + u_pulse * 0.15 * exp(-beat * 6.0) + 0.04 * u_shake;
  float aspect = u_resolution.x / u_resolution.y;
  vec2 p = (v_uv - 0.5) * vec2(aspect, 1.0);
  p = mat2(cos(rot), -sin(rot), sin(rot), cos(rot)) * p;
  vec2 uv = p / vec2(aspect, 1.0) / zoom + 0.5 + off;
  outColor = texture(u_tex, uv);
}
`,
  paramsFromClip: (f) => {
    const shake = clamp01(f.motionShake ?? 0);
    const pulse = clamp01(f.motionPulse ?? 0);
    if (shake <= 0 && pulse <= 0) return null;
    return { shake, shakeSpeed: clamp01(f.motionShakeSpeed ?? 0.5), pulse, pulseRate: clampRange(f.motionPulseRate ?? 2, 0.1, 10) };
  },
  scaleParams: (p, e) => ({ ...p, shake: p.shake * e, pulse: p.pulse * e }),
  setUniforms: (gl, u, p) => {
    gl.uniform1f(u("u_shake"), p.shake);
    gl.uniform1f(u("u_shakeSpeed"), p.shakeSpeed);
    gl.uniform1f(u("u_pulse"), p.pulse);
    gl.uniform1f(u("u_pulseRate"), p.pulseRate);
  },
};

// ---------------------------------------------------------------------------
// Letterbox: black bars to a target aspect ratio. Bars are computed against
// the frame being rendered, so they match the project when the source shares
// its aspect (the usual case).
// ---------------------------------------------------------------------------

export interface LetterboxParams { ratio: number }

export const letterbox: EffectDef<LetterboxParams> = {
  id: "letterbox",
  label: "Letterbox",
  producesAlpha: false,
  fragmentSource: `
uniform float u_ratio;
void main() {
  vec4 c = texture(u_tex, v_uv);
  float aspect = u_resolution.x / u_resolution.y;
  float bar = 0.0;
  if (u_ratio > aspect) {
    float h = 0.5 * (1.0 - aspect / u_ratio);
    bar = step(v_uv.y, h) + step(1.0 - h, v_uv.y);
  } else {
    float w = 0.5 * (1.0 - u_ratio / aspect);
    bar = step(v_uv.x, w) + step(1.0 - w, v_uv.x);
  }
  outColor = vec4(c.rgb * (1.0 - min(bar, 1.0)), max(c.a, min(bar, 1.0)));
}
`,
  paramsFromClip: (f) => ((f.letterboxRatio ?? 0) > 0 ? { ratio: clampRange(f.letterboxRatio ?? 0, 0.2, 5) } : null),
  setUniforms: (gl, u, p) => gl.uniform1f(u("u_ratio"), p.ratio),
};

// ---------------------------------------------------------------------------
// Compression artifacts: the "bad bitrate" look. Blocking on flat areas,
// per-block quantization, chroma at a coarser grid than luma, mosquito noise
// and ringing along strong edges, seams on the block grid, and the odd
// dropped block. Amount is the bitrate knob; block size the macroblock size.
// ---------------------------------------------------------------------------

export interface CompressionParams { amount: number; blockSize: number }

export const compression: EffectDef<CompressionParams> = {
  id: "compression",
  label: "Compression artifacts",
  producesAlpha: false,
  fragmentSource: `
uniform float u_amount;
uniform float u_block; // macroblock size in pixels
void main() {
  float seed = frameSeed();
  vec2 px = v_uv * u_resolution;
  vec2 texel = 1.0 / u_resolution;
  vec4 c = texture(u_tex, v_uv);

  // Macroblock average from four taps inside the block.
  vec2 blockId = floor(px / u_block);
  vec3 avg = vec3(0.0);
  for (int i = 0; i < 2; i++) {
    for (int j = 0; j < 2; j++) {
      avg += texture(u_tex, (blockId + vec2(float(i) * 0.5 + 0.25, float(j) * 0.5 + 0.25)) * u_block * texel).rgb;
    }
  }
  avg *= 0.25;

  // Flat areas collapse to their block; detailed areas keep some texture
  // until the bitrate gets really bad.
  float detail = length(c.rgb - avg);
  float keep = smoothstep(0.06, 0.4, detail) * (1.0 - u_amount);
  vec3 col = mix(avg, c.rgb, keep);

  // Quantize to fewer levels as the bitrate drops.
  float levels = mix(40.0, 6.0, u_amount);
  col = floor(col * levels + 0.5) / levels;

  // Chroma subsampling: color from a grid twice as coarse, luma stays.
  vec2 cBlock = floor(px / (u_block * 2.0));
  vec3 chromaSrc = texture(u_tex, (cBlock + 0.5) * u_block * 2.0 * texel).rgb;
  vec3 subsampled = luma(col) + (chromaSrc - luma(chromaSrc));
  col = mix(col, subsampled, 0.85 * u_amount);

  // Edge strength from a small luma gradient.
  float gx = luma(texture(u_tex, v_uv + vec2(texel.x * 2.0, 0.0)).rgb) - luma(texture(u_tex, v_uv - vec2(texel.x * 2.0, 0.0)).rgb);
  float gy = luma(texture(u_tex, v_uv + vec2(0.0, texel.y * 2.0)).rgb) - luma(texture(u_tex, v_uv - vec2(0.0, texel.y * 2.0)).rgb);
  float edge = smoothstep(0.08, 0.5, abs(gx) + abs(gy));
  // Ringing: overshoot the difference from the block average near edges.
  col += (c.rgb - avg) * 0.7 * edge * u_amount;
  // Mosquito noise: speckle that hugs edges and changes every frame.
  col += (hash21(px + vec2(seed * 13.0, seed * 7.0)) - 0.5) * 0.4 * edge * u_amount;

  // Faint seams on the block grid.
  vec2 f = fract(px / u_block);
  float seam = min(step(f.x, 1.0 / u_block) + step(f.y, 1.0 / u_block), 1.0);
  col *= 1.0 - 0.08 * u_amount * seam;

  // Dropped blocks: a few blocks per second go flat and greenish-grey.
  float drop = step(1.0 - 0.012 * u_amount, hash21(blockId + vec2(floor(seed / 4.0) * 7.0, 3.0)));
  col = mix(col, vec3(luma(col)) * 0.85 + vec3(-0.04, 0.06, 0.0), drop);

  outColor = vec4(clamp(col, 0.0, 1.0), c.a);
}
`,
  paramsFromClip: (f) => (f.compressionEnabled ? { amount: clamp01(f.compressionAmount ?? 0.6), blockSize: clamp01(f.compressionBlockSize ?? 0.4) } : null),
  scaleParams: (p, e) => ({ ...p, amount: p.amount * e }),
  setUniforms: (gl, u, p) => {
    // Macroblocks are a fixed pixel size in real codecs; scale with frame
    // height so 1080p and 540p sources read the same after export scaling.
    const res = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const block = Math.max(2, (4 + p.blockSize * 20) * (res[3] / 540));
    gl.uniform1f(u("u_amount"), p.amount);
    gl.uniform1f(u("u_block"), block);
  },
};
