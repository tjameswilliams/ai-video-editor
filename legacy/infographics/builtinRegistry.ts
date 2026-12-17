/**
 * Built-in component registry, extracted from registry.ts so the server
 * can import it from a scoped Remotion bundle entry without also dragging
 * in customRegistry.generated.ts (which static-imports every custom
 * component on disk and bloats bundle time linearly with their count).
 *
 * registry.ts re-exports this and merges it with CUSTOM_REGISTRY for the
 * usual global render path.
 */

import type { ComponentType } from "react";
import { TextBasic } from "./components/text/Basic";
import { ShapeRect } from "./components/shape/Rect";
import { ShapeCircle } from "./components/shape/Circle";
import { ImageBasic } from "./components/image/Basic";
import { CalloutCircle } from "./components/callout/Circle";
import { CalloutArrow } from "./components/callout/Arrow";
import { CalloutPointer } from "./components/callout/Pointer";
import { AnnotationHighlight } from "./components/annotation/Highlight";
import { LowerThirdClassic } from "./components/lowerThird/Classic";
import { LowerThirdModern } from "./components/lowerThird/Modern";
import { TitleCardFullscreen } from "./components/titleCard/Fullscreen";
import { TitleCardMinimal } from "./components/titleCard/Minimal";
import { DataVizBarChart } from "./components/dataViz/BarChart";
import { DataVizCounter } from "./components/dataViz/Counter";
import { DataVizTimer } from "./components/dataViz/Timer";
import { DataVizProgressBar } from "./components/dataViz/ProgressBar";
import { ListChecklist } from "./components/list/Checklist";
import { ListTimeline } from "./components/list/Timeline";
import { CaptionsKinetic } from "./components/captions/Kinetic";
import { AudiogramBars } from "./components/audiogram/Bars";
import { CodeReveal } from "./components/code/Reveal";

export const BUILTIN_REGISTRY: Record<string, ComponentType<any>> = {
  "text.basic": TextBasic,
  "shape.rect": ShapeRect,
  "shape.circle": ShapeCircle,
  "image.basic": ImageBasic,
  "callout.circle": CalloutCircle,
  "callout.arrow": CalloutArrow,
  "callout.pointer": CalloutPointer,
  "annotation.highlight": AnnotationHighlight,
  "lowerThird.classic": LowerThirdClassic,
  "lowerThird.modern": LowerThirdModern,
  "titleCard.fullscreen": TitleCardFullscreen,
  "titleCard.minimal": TitleCardMinimal,
  "dataViz.barChart": DataVizBarChart,
  "dataViz.counter": DataVizCounter,
  "dataViz.timer": DataVizTimer,
  "dataViz.progressBar": DataVizProgressBar,
  "list.checklist": ListChecklist,
  "list.timeline": ListTimeline,
  "captions.kinetic": CaptionsKinetic,
  "audiogram.bars": AudiogramBars,
  "code.reveal": CodeReveal,
};
