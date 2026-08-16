/**
 * Zod schemas for each infographic component, keyed by component id.
 * These are the source of truth for:
 *   - LLM tool validation (server/lib/tools/infographicOps.ts)
 *   - Auto-generated property forms (client InfographicPropertiesPanel)
 *   - Preview-export parity (same props on both sides)
 *
 * Each component's `properties` column on the overlays table is validated
 * against the corresponding schema. Use `.describe("color"|"asset"|...)` to
 * give the auto-form UI hints.
 */

import { z } from "zod";

export const textBasicSchema = z.object({
  text: z.string().default(""),
  fontSize: z.number().min(1).default(24),
  fontFamily: z.string().default("sans-serif"),
  fontWeight: z.string().default("normal"),
  fontStyle: z.string().default("normal"),
  color: z.string().describe("color").default("#ffffff"),
  backgroundColor: z.string().describe("color").default("transparent"),
  padding: z.number().min(0).default(0),
  borderRadius: z.number().min(0).default(0),
  textAlign: z.enum(["left", "center", "right"]).default("center"),
  verticalAlign: z.enum(["top", "center", "bottom"]).default("center"),
  lineHeight: z.number().min(0.1).default(1.2),
  shadow: z.string().default(""),
});

export type TextBasicProps = z.infer<typeof textBasicSchema>;

export const shapeRectSchema = z.object({
  fillColor: z.string().describe("color").default("transparent"),
  strokeColor: z.string().describe("color").default("#ffffff"),
  strokeWidth: z.number().min(0).default(0),
  borderRadius: z.number().min(0).default(0),
});

export type ShapeRectProps = z.infer<typeof shapeRectSchema>;

export const shapeCircleSchema = z.object({
  fillColor: z.string().describe("color").default("transparent"),
  strokeColor: z.string().describe("color").default("#ffffff"),
  strokeWidth: z.number().min(0).default(0),
});

export type ShapeCircleProps = z.infer<typeof shapeCircleSchema>;

export const imageBasicSchema = z.object({
  src: z.string().describe("asset").default(""),
  objectFit: z.enum(["contain", "cover", "fill"]).default("contain"),
});

export type ImageBasicProps = z.infer<typeof imageBasicSchema>;

/* -------------------- annotation -------------------- */

export const calloutCircleSchema = z.object({
  strokeColor: z.string().describe("color").default("#ff3b30"),
  strokeWidth: z.number().min(1).default(6),
  fillColor: z.string().describe("color").default("transparent"),
  drawDuration: z.number().min(0).default(0.6),
  pulse: z.boolean().default(true),
});
export type CalloutCircleProps = z.infer<typeof calloutCircleSchema>;

export const calloutArrowSchema = z.object({
  color: z.string().describe("color").default("#ffcc00"),
  thickness: z.number().min(1).default(8),
  /** Direction the arrow tip points, from the text anchor. */
  direction: z.enum(["up", "down", "left", "right", "upLeft", "upRight", "downLeft", "downRight"]).default("down"),
  label: z.string().default(""),
  labelColor: z.string().describe("color").default("#ffffff"),
  labelSize: z.number().min(1).default(28),
});
export type CalloutArrowProps = z.infer<typeof calloutArrowSchema>;

export const calloutPointerSchema = z.object({
  color: z.string().describe("color").default("#00d4ff"),
  label: z.string().default("Look here"),
  labelColor: z.string().describe("color").default("#ffffff"),
  labelSize: z.number().min(1).default(24),
  dotRadius: z.number().min(1).default(10),
});
export type CalloutPointerProps = z.infer<typeof calloutPointerSchema>;

export const annotationHighlightSchema = z.object({
  color: z.string().describe("color").default("#ffff00"),
  opacity: z.number().min(0).max(1).default(0.35),
  borderRadius: z.number().min(0).default(8),
  padding: z.number().min(0).default(6),
});
export type AnnotationHighlightProps = z.infer<typeof annotationHighlightSchema>;

/* -------------------- branding -------------------- */

export const lowerThirdClassicSchema = z.object({
  title: z.string().default("Jane Doe"),
  subtitle: z.string().default("Senior Engineer"),
  accentColor: z.string().describe("color").default("#3b82f6"),
  titleColor: z.string().describe("color").default("#ffffff"),
  subtitleColor: z.string().describe("color").default("#e5e7eb"),
  backgroundColor: z.string().describe("color").default("#111827cc"),
  titleSize: z.number().min(1).default(52),
  subtitleSize: z.number().min(1).default(28),
});
export type LowerThirdClassicProps = z.infer<typeof lowerThirdClassicSchema>;

export const lowerThirdModernSchema = z.object({
  title: z.string().default("Jane Doe"),
  subtitle: z.string().default("Senior Engineer"),
  barColor: z.string().describe("color").default("#ff3b30"),
  titleColor: z.string().describe("color").default("#ffffff"),
  subtitleColor: z.string().describe("color").default("#d1d5db"),
  titleSize: z.number().min(1).default(54),
  subtitleSize: z.number().min(1).default(26),
});
export type LowerThirdModernProps = z.infer<typeof lowerThirdModernSchema>;

export const titleCardFullscreenSchema = z.object({
  title: z.string().default("Big Idea"),
  subtitle: z.string().default(""),
  backgroundColor: z.string().describe("color").default("#0a0a0a"),
  titleColor: z.string().describe("color").default("#ffffff"),
  subtitleColor: z.string().describe("color").default("#9ca3af"),
  titleSize: z.number().min(1).default(140),
  subtitleSize: z.number().min(1).default(40),
  accentColor: z.string().describe("color").default("#3b82f6"),
});
export type TitleCardFullscreenProps = z.infer<typeof titleCardFullscreenSchema>;

export const titleCardMinimalSchema = z.object({
  title: z.string().default("Chapter One"),
  lineColor: z.string().describe("color").default("#ffffff"),
  titleColor: z.string().describe("color").default("#ffffff"),
  backgroundColor: z.string().describe("color").default("transparent"),
  titleSize: z.number().min(1).default(96),
});
export type TitleCardMinimalProps = z.infer<typeof titleCardMinimalSchema>;

/* -------------------- data viz -------------------- */

export const barChartDataPointSchema = z.object({
  label: z.string().default(""),
  value: z.number().default(0),
  color: z.string().describe("color").optional(),
});

export const dataVizBarChartSchema = z.object({
  title: z.string().default(""),
  data: z.array(barChartDataPointSchema).default([
    { label: "A", value: 30 },
    { label: "B", value: 60 },
    { label: "C", value: 90 },
  ]),
  barColor: z.string().describe("color").default("#3b82f6"),
  labelColor: z.string().describe("color").default("#ffffff"),
  valueColor: z.string().describe("color").default("#ffffff"),
  titleColor: z.string().describe("color").default("#ffffff"),
  backgroundColor: z.string().describe("color").default("#111827"),
  titleSize: z.number().min(1).default(34),
  labelSize: z.number().min(1).default(22),
  valueSize: z.number().min(1).default(24),
  showValues: z.boolean().default(true),
});
export type DataVizBarChartProps = z.infer<typeof dataVizBarChartSchema>;

export const dataVizCounterSchema = z.object({
  from: z.number().default(0),
  to: z.number().default(100),
  prefix: z.string().default(""),
  suffix: z.string().default(""),
  decimals: z.number().min(0).default(0),
  color: z.string().describe("color").default("#ffffff"),
  fontSize: z.number().min(1).default(120),
  fontWeight: z.string().default("bold"),
  duration: z.number().min(0).default(1.5),
  label: z.string().default(""),
  labelColor: z.string().describe("color").default("#9ca3af"),
  labelSize: z.number().min(1).default(32),
});
export type DataVizCounterProps = z.infer<typeof dataVizCounterSchema>;

export const dataVizTimerSchema = z.object({
  // "down" = countdown from startSeconds to 0; "up" = stopwatch from startSeconds.
  mode: z.enum(["up", "down"]).default("down"),
  startSeconds: z.number().min(0).default(60),
  // How the clock is rendered. "s" = raw seconds (e.g. 90), "mm:ss" = 01:30, etc.
  format: z.enum(["s", "m:ss", "mm:ss", "h:mm:ss"]).default("mm:ss"),
  decimals: z.number().min(0).max(3).default(0),
  // Countdown only: hold at 0 once it hits zero instead of going negative.
  freezeAtZero: z.boolean().default(true),
  prefix: z.string().default(""),
  suffix: z.string().default(""),
  color: z.string().describe("color").default("#ffffff"),
  fontSize: z.number().min(1).default(140),
  fontWeight: z.string().default("bold"),
  fontFamily: z.string().default("sans-serif"),
  backgroundColor: z.string().describe("color").default("transparent"),
  padding: z.number().min(0).default(0),
  borderRadius: z.number().min(0).default(0),
  textAlign: z.enum(["left", "center", "right"]).default("center"),
  shadow: z.string().default(""),
  label: z.string().default(""),
  labelColor: z.string().describe("color").default("#9ca3af"),
  labelSize: z.number().min(1).default(32),
  // Countdown urgency: when remaining <= warnThreshold seconds, switch to warnColor
  // (and optionally pulse). 0 disables. Ignored when counting up.
  warnThreshold: z.number().min(0).default(0),
  warnColor: z.string().describe("color").default("#ef4444"),
  pulseOnWarn: z.boolean().default(true),
});
export type DataVizTimerProps = z.infer<typeof dataVizTimerSchema>;

export const dataVizProgressBarSchema = z.object({
  percent: z.number().min(0).max(100).default(75),
  label: z.string().default(""),
  barColor: z.string().describe("color").default("#22c55e"),
  trackColor: z.string().describe("color").default("#27272a"),
  labelColor: z.string().describe("color").default("#ffffff"),
  labelSize: z.number().min(1).default(28),
  height: z.number().min(1).default(40),
  borderRadius: z.number().min(0).default(20),
  duration: z.number().min(0).default(1),
  showPercent: z.boolean().default(true),
});
export type DataVizProgressBarProps = z.infer<typeof dataVizProgressBarSchema>;

/* -------------------- list -------------------- */

export const checklistItemSchema = z.object({
  text: z.string().default(""),
  done: z.boolean().default(false),
});

export const listChecklistSchema = z.object({
  title: z.string().default(""),
  items: z.array(checklistItemSchema).default([
    { text: "First item", done: false },
    { text: "Second item", done: false },
    { text: "Third item", done: false },
  ]),
  checkColor: z.string().describe("color").default("#22c55e"),
  textColor: z.string().describe("color").default("#ffffff"),
  titleColor: z.string().describe("color").default("#ffffff"),
  backgroundColor: z.string().describe("color").default("#111827"),
  titleSize: z.number().min(1).default(34),
  itemSize: z.number().min(1).default(28),
  staggerDelay: z.number().min(0).default(0.3),
});
export type ListChecklistProps = z.infer<typeof listChecklistSchema>;

export const timelineStepSchema = z.object({
  label: z.string().default(""),
  caption: z.string().default(""),
});

export const listTimelineSchema = z.object({
  steps: z.array(timelineStepSchema).default([
    { label: "Step 1", caption: "" },
    { label: "Step 2", caption: "" },
    { label: "Step 3", caption: "" },
  ]),
  accentColor: z.string().describe("color").default("#3b82f6"),
  textColor: z.string().describe("color").default("#ffffff"),
  captionColor: z.string().describe("color").default("#9ca3af"),
  labelSize: z.number().min(1).default(28),
  captionSize: z.number().min(1).default(20),
  staggerDelay: z.number().min(0).default(0.35),
});
export type ListTimelineProps = z.infer<typeof listTimelineSchema>;

/* -------------------- data-driven: captions / audio / code -------------------- */

/**
 * One timed caption span. Either whole-segment ("sentence") or individual word
 * - the component handles both. Timings are in ABSOLUTE seconds within the
 * overlay's timeline (0 = overlay start). The server-side builder tool maps
 * project-timeline timestamps into this relative space.
 */
export const captionSpanSchema = z.object({
  start: z.number(),
  end: z.number(),
  text: z.string(),
  /** Optional per-word splits within this span; if present, drives word-level reveal. */
  words: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() })).optional(),
  speaker: z.string().optional(),
});

export const captionsKineticSchema = z.object({
  spans: z.array(captionSpanSchema).default([]),
  /** "tiktok" = single active word highlighted with pop-in; "karaoke" = rolling highlight across the full line; "subtitle" = classic line reveal. */
  style: z.enum(["tiktok", "karaoke", "subtitle"]).default("tiktok"),
  fontSize: z.number().min(1).default(72),
  fontFamily: z.string().default("sans-serif"),
  fontWeight: z.string().default("800"),
  color: z.string().describe("color").default("#ffffff"),
  highlightColor: z.string().describe("color").default("#ffcc00"),
  backgroundColor: z.string().describe("color").default("transparent"),
  textShadow: z.string().default("0 2px 8px rgba(0,0,0,0.85)"),
  maxWordsPerLine: z.number().min(1).default(3),
  align: z.enum(["left", "center", "right"]).default("center"),
});
export type CaptionsKineticProps = z.infer<typeof captionsKineticSchema>;

export const audiogramBarsSchema = z.object({
  /** Normalized 0..1 amplitude samples, uniformly spaced across the overlay duration. */
  samples: z.array(z.number()).default([]),
  barCount: z.number().min(1).default(48),
  barColor: z.string().describe("color").default("#3b82f6"),
  backgroundColor: z.string().describe("color").default("transparent"),
  mirrored: z.boolean().default(true),
  /** How sharply bars react to samples (>1 exaggerates, <1 dampens). */
  reactiveness: z.number().min(0).default(1.4),
  minHeightPct: z.number().min(0).max(100).default(6),
  roundedCaps: z.boolean().default(true),
  /** Visualizer style. "bars" = classic columns; "wave" = continuous SVG wave; "circular" = radial bars. */
  style: z.enum(["bars", "wave", "circular"]).default("bars"),
});
export type AudiogramBarsProps = z.infer<typeof audiogramBarsSchema>;

export const codeRevealSchema = z.object({
  code: z.string().describe("textarea").default("// your code here\nconsole.log('hello');"),
  language: z.string().default("tsx"),
  theme: z.enum(["dark", "light", "dracula", "github", "oneDark", "nightOwl"]).default("nightOwl"),
  revealMode: z.enum(["line", "char", "none"]).default("line"),
  revealDuration: z.number().min(0).default(2),
  fontSize: z.number().min(1).default(28),
  fontFamily: z.string().default("ui-monospace, SFMono-Regular, Menlo, monospace"),
  showLineNumbers: z.boolean().default(true),
  padding: z.number().min(0).default(28),
  borderRadius: z.number().min(0).default(12),
  backgroundColor: z.string().describe("color").default("#011627"),
  caret: z.boolean().default(true),
  title: z.string().default(""),
});
export type CodeRevealProps = z.infer<typeof codeRevealSchema>;

export const SCHEMAS = {
  "text.basic": textBasicSchema,
  "shape.rect": shapeRectSchema,
  "shape.circle": shapeCircleSchema,
  "image.basic": imageBasicSchema,
  "callout.circle": calloutCircleSchema,
  "callout.arrow": calloutArrowSchema,
  "callout.pointer": calloutPointerSchema,
  "annotation.highlight": annotationHighlightSchema,
  "lowerThird.classic": lowerThirdClassicSchema,
  "lowerThird.modern": lowerThirdModernSchema,
  "titleCard.fullscreen": titleCardFullscreenSchema,
  "titleCard.minimal": titleCardMinimalSchema,
  "dataViz.barChart": dataVizBarChartSchema,
  "dataViz.counter": dataVizCounterSchema,
  "dataViz.timer": dataVizTimerSchema,
  "dataViz.progressBar": dataVizProgressBarSchema,
  "list.checklist": listChecklistSchema,
  "list.timeline": listTimelineSchema,
  "captions.kinetic": captionsKineticSchema,
  "audiogram.bars": audiogramBarsSchema,
  "code.reveal": codeRevealSchema,
} as const;

export type ComponentId = keyof typeof SCHEMAS;
