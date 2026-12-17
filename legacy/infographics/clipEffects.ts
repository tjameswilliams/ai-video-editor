/**
 * GPU effect fields shared by the client (preview + bake) and the server
 * (export, agent tools). Lives next to backdrop.ts for the same reason: both
 * sides must agree on how a track-level setting and a clip-level setting
 * combine, or the preview and the export would disagree.
 *
 * Inheritance rule, per effect group: if the clip switches the effect on, the
 * clip's settings are used; otherwise the track's settings are used. A track
 * therefore applies an effect to every clip, and a clip can override the
 * track's settings with its own.
 */

export interface EffectFields {
  chromaKeyEnabled?: number | boolean | null;
  chromaKeyColor?: string | null;
  chromaKeySimilarity?: number | null;
  chromaKeyBlend?: number | null;
  chromaticAberration?: number | null;
  chromaticAberrationAngle?: number | null;
  vhsEnabled?: number | boolean | null;
  vhsGrain?: number | null;
  vhsBleed?: number | null;
  vhsTracking?: number | null;
  crtEnabled?: number | boolean | null;
  crtIntensity?: number | null;
  crtTint?: number | null;
  // Color correction (-1..1 except vignette 0..1)
  ccEnabled?: number | boolean | null;
  ccExposure?: number | null;
  ccContrast?: number | null;
  ccSaturation?: number | null;
  ccTemperature?: number | null;
  ccTint?: number | null;
  ccVignette?: number | null;
  // Named look / grade
  lookPreset?: string | null; // "none" | LOOK_PRESETS ids
  lookStrength?: number | null;
  // Region blur / pixelate (rect in % of frame, from top-left)
  regionEnabled?: number | boolean | null;
  regionMode?: string | null; // "blur" | "pixelate"
  regionX?: number | null;
  regionY?: number | null;
  regionWidth?: number | null;
  regionHeight?: number | null;
  regionAmount?: number | null;
  // Glitch
  glitchEnabled?: number | boolean | null;
  glitchAmount?: number | null;
  glitchBlocks?: number | null;
  // Old film
  filmEnabled?: number | boolean | null;
  filmSepia?: number | null;
  filmScratches?: number | null;
  filmFlicker?: number | null;
  filmJitter?: number | null;
  // Duotone
  duotoneEnabled?: number | boolean | null;
  duotoneShadow?: string | null;
  duotoneHighlight?: string | null;
  // Posterize (0 = off, 2..16 levels)
  posterizeLevels?: number | null;
  // Halftone
  halftoneEnabled?: number | boolean | null;
  halftoneSize?: number | null; // 0..1 -> dot cell size
  // Motion: camera shake + zoom pulse (0 = off)
  motionShake?: number | null;
  motionShakeSpeed?: number | null;
  motionPulse?: number | null;
  motionPulseRate?: number | null; // beats per second
  // Letterbox (0 = off, else target aspect ratio e.g. 2.35)
  letterboxRatio?: number | null;
  // Compression artifacts (bad bitrate look)
  compressionEnabled?: number | boolean | null;
  compressionAmount?: number | null;    // 0..1, higher = worse bitrate
  compressionBlockSize?: number | null; // 0..1 -> macroblock size
}

export const LOOK_PRESETS = [
  { id: "tealOrange", label: "Teal & Orange" },
  { id: "vintage", label: "Vintage" },
  { id: "faded", label: "Faded Film" },
  { id: "bwContrast", label: "B&W Contrast" },
  { id: "cinematic", label: "Cinematic" },
] as const;
export type LookPresetId = (typeof LOOK_PRESETS)[number]["id"];

export type EffectFieldName = keyof EffectFields;

export type EffectGroupId =
  | "chromaKey" | "chromaticAberration" | "vhs" | "crt"
  | "colorCorrection" | "look" | "region" | "glitch" | "film"
  | "duotone" | "posterize" | "halftone" | "motion" | "letterbox" | "compression";

export interface EffectGroup {
  id: EffectGroupId;
  fields: EffectFieldName[];
  isOn: (f: EffectFields) => boolean;
}

export const EFFECT_GROUPS: readonly EffectGroup[] = [
  {
    id: "chromaKey",
    fields: ["chromaKeyEnabled", "chromaKeyColor", "chromaKeySimilarity", "chromaKeyBlend"],
    isOn: (f) => !!f.chromaKeyEnabled,
  },
  {
    id: "chromaticAberration",
    fields: ["chromaticAberration", "chromaticAberrationAngle"],
    isOn: (f) => (f.chromaticAberration ?? 0) > 0,
  },
  {
    id: "vhs",
    fields: ["vhsEnabled", "vhsGrain", "vhsBleed", "vhsTracking"],
    isOn: (f) => !!f.vhsEnabled,
  },
  {
    id: "crt",
    fields: ["crtEnabled", "crtIntensity", "crtTint"],
    isOn: (f) => !!f.crtEnabled,
  },
  {
    id: "colorCorrection",
    fields: ["ccEnabled", "ccExposure", "ccContrast", "ccSaturation", "ccTemperature", "ccTint", "ccVignette"],
    isOn: (f) => !!f.ccEnabled,
  },
  {
    id: "look",
    fields: ["lookPreset", "lookStrength"],
    isOn: (f) => !!f.lookPreset && f.lookPreset !== "none",
  },
  {
    id: "region",
    fields: ["regionEnabled", "regionMode", "regionX", "regionY", "regionWidth", "regionHeight", "regionAmount"],
    isOn: (f) => !!f.regionEnabled,
  },
  {
    id: "compression",
    fields: ["compressionEnabled", "compressionAmount", "compressionBlockSize"],
    isOn: (f) => !!f.compressionEnabled,
  },
  {
    id: "glitch",
    fields: ["glitchEnabled", "glitchAmount", "glitchBlocks"],
    isOn: (f) => !!f.glitchEnabled,
  },
  {
    id: "film",
    fields: ["filmEnabled", "filmSepia", "filmScratches", "filmFlicker", "filmJitter"],
    isOn: (f) => !!f.filmEnabled,
  },
  {
    id: "duotone",
    fields: ["duotoneEnabled", "duotoneShadow", "duotoneHighlight"],
    isOn: (f) => !!f.duotoneEnabled,
  },
  {
    id: "posterize",
    fields: ["posterizeLevels"],
    isOn: (f) => (f.posterizeLevels ?? 0) >= 2,
  },
  {
    id: "halftone",
    fields: ["halftoneEnabled", "halftoneSize"],
    isOn: (f) => !!f.halftoneEnabled,
  },
  {
    id: "motion",
    fields: ["motionShake", "motionShakeSpeed", "motionPulse", "motionPulseRate"],
    isOn: (f) => (f.motionShake ?? 0) > 0 || (f.motionPulse ?? 0) > 0,
  },
  {
    id: "letterbox",
    fields: ["letterboxRatio"],
    isOn: (f) => (f.letterboxRatio ?? 0) > 0,
  },
];

export const EFFECT_FIELD_NAMES: readonly EffectFieldName[] = EFFECT_GROUPS.flatMap((g) => g.fields);

/** Copy only the effect fields off an arbitrary row (clip or track). */
export function pickEffectFields(row: EffectFields | null | undefined): EffectFields {
  const out: EffectFields = {};
  if (!row) return out;
  for (const name of EFFECT_FIELD_NAMES) {
    if (row[name] !== undefined) (out as Record<string, unknown>)[name] = row[name];
  }
  return out;
}

/**
 * Resolve the effect settings that apply to a clip given its track. See the
 * inheritance rule at the top of this file.
 */
export function mergeEffectFields(
  track: EffectFields | null | undefined,
  clip: EffectFields | null | undefined,
): EffectFields {
  const out: EffectFields = {};
  for (const group of EFFECT_GROUPS) {
    const source = clip && group.isOn(clip) ? clip : track;
    if (!source) continue;
    for (const name of group.fields) {
      (out as Record<string, unknown>)[name] = source[name] ?? null;
    }
  }
  return out;
}

/** Which groups a clip gets from its track rather than from itself. */
export function inheritedEffectGroups(track: EffectFields | null | undefined, clip: EffectFields): EffectGroup["id"][] {
  if (!track) return [];
  return EFFECT_GROUPS.filter((g) => !g.isOn(clip) && g.isOn(track)).map((g) => g.id);
}
