/**
 * Effect bake: render a clip's opaque GPU effects into an H.264 intermediate
 * that the server-side FFmpeg export uses in place of the original source.
 *
 * Pipeline: hidden <video> seeks frame by frame through the trimmed range,
 * each frame runs through the same WebGL passes the preview uses, and a
 * WebCodecs VideoEncoder turns the canvas into Annex B H.264. The chunks are
 * posted to the server, which remuxes them into an MP4 (no re-encode).
 *
 * Only the trimmed range is rendered, at the project frame rate. The server
 * rewrites the clip's trim to start at 0 on the baked file; everything after
 * trim in the FFmpeg chain (speed, flip, rotate, zoom, chroma key, canvas
 * placement) applies to the baked file unchanged.
 *
 * Known limits of this spike:
 * - Decoding goes through <video> seeks, which is deterministic but slow
 *   (roughly 20 to 60 frames/s). A WebCodecs VideoDecoder fed by an MP4
 *   demuxer would be several times faster.
 * - The whole encoded clip is held in memory before upload.
 */

import { api } from "../../api/client";
import { createGlPipeline } from "./glPipeline";
import { bakeParams, resolveBakeEffects, type EffectClipFields, type EffectEnvelopes } from "./registry";

export interface BakeableClip extends EffectClipFields {
  id: string;
  filePath: string;
  updatedAt?: string | null;
  trimStart: number | null;
  trimEnd: number | null;
  duration: number | null;
  speed?: number | null;
  speedRampIn?: number | null;
  speedRampOut?: number | null;
  reverse?: number | boolean | null;
}

export interface BakeTiming {
  /** Per-effect envelopes for the frame at a source time. */
  envelopeAt: (sourceTime: number) => EffectEnvelopes | undefined;
  /** Stable description of the windows, folded into the cache key. */
  key: string;
}

export interface BakeProgress {
  clipId: string;
  frame: number;
  totalFrames: number;
}

/** Cache key covering every input that changes the baked pixels. */
export async function computeBakeKey(clip: BakeableClip, frameRate: number, fields: EffectClipFields = clip, windowsKey = ""): Promise<string> {
  const payload = JSON.stringify({
    v: 2,
    file: clip.filePath,
    updatedAt: clip.updatedAt ?? null,
    trimStart: clip.trimStart ?? 0,
    trimEnd: clip.trimEnd ?? clip.duration ?? 0,
    speed: [clip.speed ?? 1, clip.speedRampIn ?? 0, clip.speedRampOut ?? 0, clip.reverse ? 1 : 0],
    frameRate,
    effects: bakeParams(fields),
    windows: windowsKey,
  });
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  }
  // Fallback for non-secure contexts: djb2 over the payload, twice with
  // different seeds to get 64 bits.
  let h1 = 5381;
  let h2 = 52711;
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    h1 = ((h1 << 5) + h1 + c) >>> 0;
    h2 = ((h2 << 5) + h2 + c) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function isBakeSupported(): boolean {
  return typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined";
}

function pickAvcCodec(width: number, height: number, frameRate: number): string {
  // High profile. Level 4.0 covers 1080p30; 5.1 covers 4K30 / 1080p120.
  const macroblocksPerSecond = Math.ceil(width / 16) * Math.ceil(height / 16) * frameRate;
  return macroblocksPerSecond > 245760 ? "avc1.640033" : "avc1.640028";
}

function waitForEvent(target: EventTarget, type: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      target.removeEventListener(type, onEvent);
      target.removeEventListener("error", onError);
      reject(new Error(`Timed out waiting for video "${type}"`));
    }, timeoutMs);
    const onEvent = () => {
      clearTimeout(timer);
      target.removeEventListener("error", onError);
      resolve();
    };
    const onError = () => {
      clearTimeout(timer);
      target.removeEventListener(type, onEvent);
      reject(new Error("Video failed to load for bake"));
    };
    target.addEventListener(type, onEvent, { once: true });
    target.addEventListener("error", onError, { once: true });
  });
}

async function seekTo(video: HTMLVideoElement, time: number) {
  if (Math.abs(video.currentTime - time) < 1e-4 && video.readyState >= 2) return;
  const seeked = waitForEvent(video, "seeked", 10_000);
  video.currentTime = time;
  await seeked;
}

/**
 * Bake one clip. Returns the stored name of the baked MP4 in the uploads
 * directory. Skips the render when the server already has this key.
 * `fields` is the clip's effective effect settings after track inheritance
 * (mergeEffectFields); it defaults to the clip's own fields.
 */
export async function bakeClip(
  clip: BakeableClip,
  frameRate: number,
  onProgress?: (p: BakeProgress) => void,
  fields: EffectClipFields = clip,
  timing?: BakeTiming,
): Promise<string> {
  if (!isBakeSupported()) throw new Error("This browser cannot encode video (WebCodecs unavailable)");
  const effects = resolveBakeEffects(fields);
  if (effects.length === 0) throw new Error("Clip has no bakeable effects");

  const key = await computeBakeKey(clip, frameRate, fields, timing?.key ?? "");
  const existing = await api.getBake(key);
  if (existing.exists && existing.storedName) return existing.storedName;

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = api.mediaUrl(clip.filePath);
  await waitForEvent(video, "loadedmetadata", 30_000);
  if (video.videoWidth === 0) throw new Error("Video has no picture");

  // H.264 needs even dimensions.
  const width = video.videoWidth & ~1;
  const height = video.videoHeight & ~1;

  const canvas = document.createElement("canvas");
  const pipeline = createGlPipeline(canvas);
  pipeline.resize(width, height);
  const passes = effects.map((e) => e.pass);

  const trimStart = clip.trimStart ?? 0;
  const trimEnd = clip.trimEnd ?? clip.duration ?? video.duration;
  const totalFrames = Math.max(1, Math.round((trimEnd - trimStart) * frameRate));

  const chunks: Uint8Array[] = [];
  let encodeError: Error | null = null;
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      chunks.push(buf);
    },
    error: (e) => {
      encodeError = e instanceof Error ? e : new Error(String(e));
    },
  });

  const config: VideoEncoderConfig = {
    codec: pickAvcCodec(width, height, frameRate),
    width,
    height,
    framerate: frameRate,
    // Generous bitrate: this is an intermediate, so favor quality over size.
    bitrate: Math.round(width * height * frameRate * 0.2),
    latencyMode: "quality",
    avc: { format: "annexb" },
  };
  const support = await VideoEncoder.isConfigSupported(config);
  if (!support.supported) throw new Error(`H.264 encoding not supported for ${width}x${height}@${frameRate}`);
  encoder.configure(config);

  try {
    const keyframeInterval = Math.max(1, Math.round(frameRate * 2));
    for (let i = 0; i < totalFrames; i++) {
      if (encodeError) throw encodeError;
      const t = Math.min(trimStart + i / frameRate, Math.max(0, video.duration - 1 / frameRate));
      await seekTo(video, t);
      const env = timing?.envelopeAt(t);
      const framePasses = env ? resolveBakeEffects(fields, env).map((e) => e.pass) : passes;
      pipeline.render(video, framePasses, { time: t });

      const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1_000_000) / frameRate) });
      encoder.encode(frame, { keyFrame: i % keyframeInterval === 0 });
      frame.close();

      // Backpressure: let the encoder drain before queuing more.
      while (encoder.encodeQueueSize > 8) {
        await new Promise((r) => setTimeout(r, 4));
      }
      onProgress?.({ clipId: clip.id, frame: i + 1, totalFrames });
    }
    await encoder.flush();
    if (encodeError) throw encodeError;
  } finally {
    try { encoder.close(); } catch { /* already closed */ }
    pipeline.destroy({ loseContext: true });
    video.removeAttribute("src");
    video.load();
  }

  const blob = new Blob(chunks as BlobPart[], { type: "video/h264" });
  const result = await api.uploadBake(key, blob, { frameRate, width, height });
  return result.storedName;
}
