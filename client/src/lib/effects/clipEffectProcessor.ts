/**
 * Live preview renderer: draws the current frame of a <video> element through
 * the clip's GPU effect chain onto a <canvas> that sits over the video.
 *
 * Replaces the Canvas 2D chroma key loop, which read every pixel back on the
 * CPU each frame. Here the frame is uploaded once as a texture and the whole
 * chain runs on the GPU, so full-resolution preview is cheap.
 */

import { createGlPipeline, type GlPipeline } from "./glPipeline";
import { resolveClipEffects, type EffectClipFields, type EffectEnvelopes } from "./registry";

/** Cap the preview render size; the canvas is scaled by CSS anyway. */
const MAX_PREVIEW_WIDTH = 1920;

export interface ClipEffectProcessor {
  start: () => void;
  stop: () => void;
  /**
   * Swap in a new effect chain (call when clip effect fields or windows
   * change). `envelopeAt` maps the video's source time to per-effect
   * envelopes; omit it when nothing is timed.
   */
  setClip: (clip: EffectClipFields, envelopeAt?: (sourceTime: number) => EffectEnvelopes | undefined) => void;
  readonly isRunning: boolean;
}

export function createClipEffectProcessor(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  clip: EffectClipFields,
  envelopeAt?: (sourceTime: number) => EffectEnvelopes | undefined,
): ClipEffectProcessor {
  let pipeline: GlPipeline | null = createGlPipeline(canvas);
  let fields = clip;
  let envelopes = envelopeAt;
  let passes = resolveClipEffects(clip).map((e) => e.pass);
  let running = false;
  let frameId = 0;
  let lastRenderedTime = -1;
  let dirty = true;

  function renderFrame() {
    if (!running || !pipeline) return;
    frameId = requestAnimationFrame(renderFrame);

    if (video.readyState < 2 || video.videoWidth === 0) return;
    // Skip work while paused on an already-rendered frame.
    if (!dirty && video.currentTime === lastRenderedTime && video.paused) return;

    const scale = Math.min(1, MAX_PREVIEW_WIDTH / video.videoWidth);
    pipeline.resize(Math.round(video.videoWidth * scale), Math.round(video.videoHeight * scale));
    // Timed effects change every frame, so re-resolve the chain with the
    // envelopes for this frame. Untimed chains are resolved once in setClip.
    const env = envelopes?.(video.currentTime);
    const framePasses = env ? resolveClipEffects(fields, env).map((e) => e.pass) : passes;
    pipeline.render(video, framePasses, { time: video.currentTime });
    lastRenderedTime = video.currentTime;
    dirty = false;
  }

  return {
    start() {
      if (running) return;
      running = true;
      dirty = true;
      renderFrame();
    },
    stop() {
      running = false;
      if (frameId) cancelAnimationFrame(frameId);
      frameId = 0;
      pipeline?.destroy();
      pipeline = null;
    },
    setClip(next, nextEnvelopeAt) {
      fields = next;
      envelopes = nextEnvelopeAt;
      passes = resolveClipEffects(next).map((e) => e.pass);
      dirty = true;
    },
    get isRunning() {
      return running;
    },
  };
}
