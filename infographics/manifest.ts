/**
 * ComponentManifest - single source of truth for the infographic library.
 *
 * Consumed by:
 *   - list_infographic_components (LLM discovery)
 *   - InfographicLibrary drawer thumbnails
 *   - Auto-generated InfographicPropertiesPanel
 *   - overlayRouter.pickStrategy (canvas vs remotion)
 *   - systemPrompt catalog injection
 *
 * Bump schemaVersion when a component's prop shape changes in a way that
 * invalidates the content-addressed render cache (Phase 5).
 */

import type { z } from "zod";
import {
  textBasicSchema,
  shapeRectSchema,
  shapeCircleSchema,
  imageBasicSchema,
  calloutCircleSchema,
  calloutArrowSchema,
  calloutPointerSchema,
  annotationHighlightSchema,
  lowerThirdClassicSchema,
  lowerThirdModernSchema,
  titleCardFullscreenSchema,
  titleCardMinimalSchema,
  dataVizBarChartSchema,
  dataVizCounterSchema,
  dataVizTimerSchema,
  dataVizProgressBarSchema,
  listChecklistSchema,
  listTimelineSchema,
  captionsKineticSchema,
  audiogramBarsSchema,
  codeRevealSchema,
  SCHEMAS,
} from "./schemas";

export type Category = "dataViz" | "annotation" | "branding" | "list" | "legacy" | "captions" | "audio" | "code";
export type RenderStrategy = "canvas" | "remotion";

export interface ComponentManifest {
  id: string;
  name: string;
  category: Category;
  description: string;
  propsSchema: z.ZodTypeAny;
  exampleProps: Record<string, unknown>;
  defaultDuration: number;
  idealDurationRange: [number, number];
  renderStrategy: RenderStrategy;
  supportsVideoInteraction: boolean;
  recommendedSize?: { width: number; height: number };
  thumbnailFrame?: number;
}

export const MANIFEST: Record<string, ComponentManifest> = {
  "text.basic": {
    id: "text.basic",
    name: "Text",
    category: "legacy",
    description:
      "A plain text overlay - headline, caption, or label. Legacy-compatible; renders through the fast canvas path when using only fade/slide presets.",
    propsSchema: textBasicSchema,
    exampleProps: {
      text: "Hello",
      fontSize: 48,
      color: "#ffffff",
      backgroundColor: "transparent",
      textAlign: "center",
      verticalAlign: "center",
    },
    defaultDuration: 3,
    idealDurationRange: [1, 10],
    renderStrategy: "canvas",
    supportsVideoInteraction: false,
    recommendedSize: { width: 40, height: 10 },
  },
  "shape.rect": {
    id: "shape.rect",
    name: "Rectangle",
    category: "legacy",
    description:
      "A solid or outlined rectangle with optional border-radius. Useful as a callout background, divider, or simple block.",
    propsSchema: shapeRectSchema,
    exampleProps: {
      fillColor: "#000000cc",
      strokeColor: "#ffffff",
      strokeWidth: 0,
      borderRadius: 8,
    },
    defaultDuration: 3,
    idealDurationRange: [1, 30],
    renderStrategy: "canvas",
    supportsVideoInteraction: false,
    recommendedSize: { width: 30, height: 20 },
  },
  "shape.circle": {
    id: "shape.circle",
    name: "Circle",
    category: "legacy",
    description:
      "A solid or outlined circle/ellipse. Fills the bounding box - use square size for a true circle.",
    propsSchema: shapeCircleSchema,
    exampleProps: {
      fillColor: "transparent",
      strokeColor: "#ff0000",
      strokeWidth: 6,
    },
    defaultDuration: 3,
    idealDurationRange: [1, 30],
    renderStrategy: "canvas",
    supportsVideoInteraction: false,
    recommendedSize: { width: 15, height: 25 },
  },
  "image.basic": {
    id: "image.basic",
    name: "Image",
    category: "legacy",
    description:
      "Displays an image asset in the chosen objectFit mode (contain/cover/fill).",
    propsSchema: imageBasicSchema,
    exampleProps: {
      src: "",
      objectFit: "contain",
    },
    defaultDuration: 5,
    idealDurationRange: [1, 60],
    renderStrategy: "canvas",
    supportsVideoInteraction: false,
    recommendedSize: { width: 30, height: 30 },
  },

  /* -------------------- annotation -------------------- */
  "callout.circle": {
    id: "callout.circle",
    name: "Circle callout",
    category: "annotation",
    description:
      "Animated circle drawn around a target item, with an optional gentle pulse. Use with suggest_annotation_position / annotate_item to place it over a described object in a video frame.",
    propsSchema: calloutCircleSchema,
    exampleProps: { strokeColor: "#ff3b30", strokeWidth: 8, fillColor: "transparent", drawDuration: 0.6, pulse: true },
    defaultDuration: 3,
    idealDurationRange: [1, 8],
    renderStrategy: "remotion",
    supportsVideoInteraction: true,
    recommendedSize: { width: 12, height: 18 },
    thumbnailFrame: 20,
  },
  "callout.arrow": {
    id: "callout.arrow",
    name: "Arrow callout",
    category: "annotation",
    description:
      "Arrow that draws from an anchor point toward a target, with an optional label near the tail. `direction` sets which way the tip points.",
    propsSchema: calloutArrowSchema,
    exampleProps: { color: "#ffcc00", thickness: 8, direction: "down", label: "here", labelColor: "#ffffff", labelSize: 28 },
    defaultDuration: 3,
    idealDurationRange: [1, 6],
    renderStrategy: "remotion",
    supportsVideoInteraction: true,
    recommendedSize: { width: 20, height: 15 },
    thumbnailFrame: 18,
  },
  "callout.pointer": {
    id: "callout.pointer",
    name: "Pointer dot",
    category: "annotation",
    description:
      "Small pulsing dot with a text label. Minimal annotation when a circle/arrow is too visually heavy.",
    propsSchema: calloutPointerSchema,
    exampleProps: { color: "#00d4ff", label: "Look here", labelColor: "#ffffff", labelSize: 24, dotRadius: 10 },
    defaultDuration: 3,
    idealDurationRange: [1, 8],
    renderStrategy: "remotion",
    supportsVideoInteraction: true,
    recommendedSize: { width: 10, height: 10 },
    thumbnailFrame: 18,
  },
  "annotation.highlight": {
    id: "annotation.highlight",
    name: "Highlight",
    category: "annotation",
    description:
      "Semi-transparent 'marker highlight' that wipes across a region without obscuring it. Good for UI / document call-outs.",
    propsSchema: annotationHighlightSchema,
    exampleProps: { color: "#ffff00", opacity: 0.35, borderRadius: 8, padding: 6 },
    defaultDuration: 3,
    idealDurationRange: [1, 10],
    renderStrategy: "remotion",
    supportsVideoInteraction: true,
    recommendedSize: { width: 30, height: 8 },
    thumbnailFrame: 16,
  },

  /* -------------------- branding -------------------- */
  "lowerThird.classic": {
    id: "lowerThird.classic",
    name: "Lower third (classic)",
    category: "branding",
    description:
      "Solid bar with accent stripe, title + subtitle. Slides in from the left. Anchored to the bottom of the frame.",
    propsSchema: lowerThirdClassicSchema,
    exampleProps: { title: "Jane Doe", subtitle: "Senior Engineer", accentColor: "#3b82f6", backgroundColor: "#111827cc", titleColor: "#ffffff", subtitleColor: "#e5e7eb", titleSize: 52, subtitleSize: 28 },
    defaultDuration: 4,
    idealDurationRange: [2, 10],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 55, height: 12 },
    thumbnailFrame: 20,
  },
  "lowerThird.modern": {
    id: "lowerThird.modern",
    name: "Lower third (modern)",
    category: "branding",
    description:
      "Minimal lower third - thick accent bar scales in, title + subtitle fade up with no solid background.",
    propsSchema: lowerThirdModernSchema,
    exampleProps: { title: "Jane Doe", subtitle: "Senior Engineer", barColor: "#ff3b30", titleColor: "#ffffff", subtitleColor: "#d1d5db", titleSize: 54, subtitleSize: 26 },
    defaultDuration: 4,
    idealDurationRange: [2, 10],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 55, height: 15 },
    thumbnailFrame: 20,
  },
  "titleCard.fullscreen": {
    id: "titleCard.fullscreen",
    name: "Title card (fullscreen)",
    category: "branding",
    description:
      "Full-bleed intro/section card with a large title, optional subtitle, and an accent underline. Size to full frame (width=100, height=100).",
    propsSchema: titleCardFullscreenSchema,
    exampleProps: { title: "Big Idea", subtitle: "A subtitle goes here", backgroundColor: "#0a0a0a", titleColor: "#ffffff", subtitleColor: "#9ca3af", titleSize: 140, subtitleSize: 40, accentColor: "#3b82f6" },
    defaultDuration: 3.5,
    idealDurationRange: [2, 8],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 100, height: 100 },
    thumbnailFrame: 25,
  },
  "titleCard.minimal": {
    id: "titleCard.minimal",
    name: "Title card (minimal)",
    category: "branding",
    description:
      "Understated title with thin rules to each side. Transparent by default - sits over the video as chapter/scene headings.",
    propsSchema: titleCardMinimalSchema,
    exampleProps: { title: "Chapter One", lineColor: "#ffffff", titleColor: "#ffffff", backgroundColor: "transparent", titleSize: 96 },
    defaultDuration: 3,
    idealDurationRange: [1.5, 6],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 80, height: 20 },
    thumbnailFrame: 22,
  },

  /* -------------------- data viz -------------------- */
  "dataViz.barChart": {
    id: "dataViz.barChart",
    name: "Bar chart",
    category: "dataViz",
    description:
      "Horizontal bars with staggered spring animation and optional numeric labels. `data` is an array of {label, value, color?}.",
    propsSchema: dataVizBarChartSchema,
    exampleProps: {
      title: "Quarterly results",
      data: [{ label: "Q1", value: 30 }, { label: "Q2", value: 60 }, { label: "Q3", value: 90 }],
      barColor: "#3b82f6", labelColor: "#ffffff", valueColor: "#ffffff", titleColor: "#ffffff",
      backgroundColor: "#111827", titleSize: 34, labelSize: 22, valueSize: 24, showValues: true,
    },
    defaultDuration: 4,
    idealDurationRange: [3, 10],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 60, height: 50 },
    thumbnailFrame: 35,
  },
  "dataViz.counter": {
    id: "dataViz.counter",
    name: "Stat counter",
    category: "dataViz",
    description:
      "Count-up from `from` to `to` over `duration` seconds, with prefix/suffix and optional label. Good for stats, KPIs, revenue reveals.",
    propsSchema: dataVizCounterSchema,
    exampleProps: {
      from: 0, to: 1000, prefix: "$", suffix: "", decimals: 0,
      color: "#ffffff", fontSize: 120, fontWeight: "bold",
      duration: 1.5, label: "Revenue", labelColor: "#9ca3af", labelSize: 32,
    },
    defaultDuration: 3,
    idealDurationRange: [1.5, 6],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 40, height: 30 },
    thumbnailFrame: 25,
  },
  "dataViz.timer": {
    id: "dataViz.timer",
    name: "Timer / countdown clock",
    category: "dataViz",
    description:
      "A real, frame-accurate on-screen clock. Counts DOWN from `startSeconds` to zero, or UP as a stopwatch (`mode`). Formats as mm:ss / h:mm:ss / m:ss / raw seconds, with optional decimals for sub-second precision. Unlike dataViz.counter (which just eases a number over its own duration), this tracks TRUE elapsed time on the timeline, so a countdown is exact. Optional warning color + pulse when a countdown drops below `warnThreshold` seconds - good for deadlines and 'time remaining' urgency. IMPORTANT: the clock advances for as long as the overlay is placed, so to show a full N-second countdown reach zero, place the overlay N seconds long (endTime = startTime + startSeconds).",
    propsSchema: dataVizTimerSchema,
    exampleProps: {
      mode: "down", startSeconds: 60, format: "mm:ss", decimals: 0, freezeAtZero: true,
      prefix: "", suffix: "", color: "#ffffff", fontSize: 140, fontWeight: "bold", fontFamily: "sans-serif",
      backgroundColor: "transparent", padding: 0, borderRadius: 0, textAlign: "center", shadow: "",
      label: "TIME REMAINING", labelColor: "#9ca3af", labelSize: 32,
      warnThreshold: 10, warnColor: "#ef4444", pulseOnWarn: true,
    },
    defaultDuration: 10,
    idealDurationRange: [3, 600],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 40, height: 20 },
    thumbnailFrame: 15,
  },
  "dataViz.progressBar": {
    id: "dataViz.progressBar",
    name: "Progress bar",
    category: "dataViz",
    description:
      "Horizontal progress bar that fills to a percentage with an eased animation. Optional label + inline percent.",
    propsSchema: dataVizProgressBarSchema,
    exampleProps: {
      percent: 75, label: "Completion", barColor: "#22c55e", trackColor: "#27272a",
      labelColor: "#ffffff", labelSize: 28, height: 40, borderRadius: 20,
      duration: 1, showPercent: true,
    },
    defaultDuration: 2.5,
    idealDurationRange: [1, 6],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 55, height: 14 },
    thumbnailFrame: 20,
  },

  /* -------------------- list -------------------- */
  "list.checklist": {
    id: "list.checklist",
    name: "Checklist",
    category: "list",
    description:
      "Items reveal one after another with a stagger. `items` is an array of {text, done}. Checked items show a drawn check mark.",
    propsSchema: listChecklistSchema,
    exampleProps: {
      title: "Launch prep",
      items: [
        { text: "Landing page", done: true },
        { text: "Emails scheduled", done: true },
        { text: "Analytics wired", done: false },
      ],
      checkColor: "#22c55e", textColor: "#ffffff", titleColor: "#ffffff",
      backgroundColor: "#111827", titleSize: 34, itemSize: 28, staggerDelay: 0.3,
    },
    defaultDuration: 4,
    idealDurationRange: [2, 12],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 50, height: 45 },
    thumbnailFrame: 45,
  },
  "list.timeline": {
    id: "list.timeline",
    name: "Timeline",
    category: "list",
    description:
      "Vertical timeline. Each step reveals with a dot expanding on an accent-colored rail + label/caption fade up.",
    propsSchema: listTimelineSchema,
    exampleProps: {
      steps: [
        { label: "Idea", caption: "Napkin sketch" },
        { label: "Prototype", caption: "First working version" },
        { label: "Launch", caption: "Shipped to production" },
      ],
      accentColor: "#3b82f6", textColor: "#ffffff", captionColor: "#9ca3af",
      labelSize: 28, captionSize: 20, staggerDelay: 0.35,
    },
    defaultDuration: 5,
    idealDurationRange: [3, 15],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 45, height: 55 },
    thumbnailFrame: 50,
  },

  /* -------------------- captions / audio / code (data-driven) -------------------- */
  "captions.kinetic": {
    id: "captions.kinetic",
    name: "Kinetic captions",
    category: "captions",
    description:
      "Word-timed caption overlay with TikTok-style pop-in, karaoke highlight, or classic subtitle fade. Driven by an array of timed spans (see add_captions_from_transcription which auto-builds this from a transcribed audio/video track).",
    propsSchema: captionsKineticSchema,
    exampleProps: {
      spans: [
        { start: 0,   end: 1.2, text: "Hello there" },
        { start: 1.3, end: 2.6, text: "welcome to the show" },
        { start: 2.7, end: 4,   text: "let's get started" },
      ],
      style: "tiktok",
      fontSize: 72,
      fontWeight: "800",
      color: "#ffffff",
      highlightColor: "#ffcc00",
      backgroundColor: "transparent",
      textShadow: "0 2px 8px rgba(0,0,0,0.85)",
      maxWordsPerLine: 3,
      align: "center",
    },
    defaultDuration: 5,
    idealDurationRange: [1, 600],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 90, height: 25 },
    thumbnailFrame: 30,
  },
  "audiogram.bars": {
    id: "audiogram.bars",
    name: "Audiogram",
    category: "audio",
    description:
      "Audio-reactive bars, waveform, or circular visualization. Driven by a pre-sampled amplitude array (`samples[]`). Use add_audiogram which auto-builds samples from an audio clip on the timeline.",
    propsSchema: audiogramBarsSchema,
    exampleProps: {
      samples: Array.from({ length: 120 }, (_, i) => 0.3 + 0.6 * Math.abs(Math.sin(i * 0.4))),
      barCount: 48,
      barColor: "#3b82f6",
      backgroundColor: "transparent",
      mirrored: true,
      reactiveness: 1.4,
      minHeightPct: 6,
      roundedCaps: true,
      style: "bars",
    },
    defaultDuration: 8,
    idealDurationRange: [1, 600],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 70, height: 20 },
    thumbnailFrame: 30,
  },
  "code.reveal": {
    id: "code.reveal",
    name: "Code reveal",
    category: "code",
    description:
      "Syntax-highlighted code block that reveals line-by-line (or character-by-character) with a blinking caret. Supports tsx/js/python/rust/go/bash/json/css/html/sql/markdown via Prism grammars.",
    propsSchema: codeRevealSchema,
    exampleProps: {
      code: "function greet(name: string) {\n  console.log(`hello, ${name}`);\n  return true;\n}\n\ngreet('world');",
      language: "tsx",
      theme: "nightOwl",
      revealMode: "line",
      revealDuration: 2,
      fontSize: 28,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      showLineNumbers: true,
      padding: 28,
      borderRadius: 12,
      backgroundColor: "#011627",
      caret: true,
      title: "greet.ts",
    },
    defaultDuration: 5,
    idealDurationRange: [2, 30],
    renderStrategy: "remotion",
    supportsVideoInteraction: false,
    recommendedSize: { width: 70, height: 55 },
    thumbnailFrame: 50,
  },
};

export function getManifest(id: string): ComponentManifest | undefined {
  return MANIFEST[id];
}

export function listManifest(category?: Category): ComponentManifest[] {
  const all = Object.values(MANIFEST);
  return category ? all.filter((m) => m.category === category) : all;
}

// Re-export so importers can validate props against the same source of truth.
export { SCHEMAS };
