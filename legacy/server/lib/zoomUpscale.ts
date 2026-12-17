/**
 * AI upscaling for a zoom cut, through ComfyUI.
 *
 * A deep zoom shows fewer source pixels than the output has, so the export
 * has to interpolate. This renders the zoomed span at the size of the pixels
 * it really has, sends that through SeedVR2 on the user's ComfyUI server to
 * bring it up to the size the clip occupies in the project, and places the
 * result as an ordinary clip on a track directly above the original.
 *
 * Zooms longer than MAX_PART_SECONDS are upscaled in equal parts and joined.
 *
 * Nothing about the original clip or its zoom changes: deleting the upscaled
 * clip puts things back exactly as they were.
 */
import { and, eq, gte } from "drizzle-orm";
import { existsSync, unlinkSync } from "fs";
import { resolve } from "path";
import { db, schema } from "../db/client";
import { getUploadsDir } from "./config";
import { newId } from "./nanoid";
import { composeTimeline, getFilePath, getMediaInfo, runFFmpeg } from "./video";
import { generateThumbnails } from "./thumbnails";
import {
  downloadResult,
  getComfyConfig,
  pollForCompletion,
  queueWorkflow,
  uploadVideo,
} from "./comfyuiClient";
import {
  clipOutputToSourceTime,
  evaluateZoomAt,
  zoomRowsToRegions,
  type ZoomClipTiming,
} from "../../infographics/zoom";

/** Name of the track upscaled zooms are placed on. */
export const UPSCALE_TRACK_NAME = "Upscaled zooms";
/**
 * Longest stretch upscaled in one ComfyUI run. Every frame of a run is held in
 * memory on the ComfyUI side, so longer zooms are cut into equal parts, each
 * upscaled on its own, and joined back into one clip.
 */
const MAX_PART_SECONDS = 12;
/** MAX_PART_SECONDS is for a 1080p picture; larger pictures get shorter parts. */
const PART_REFERENCE_PIXELS = 1920 * 1080;
const MIN_PART_SECONDS = 2;
/** Above this output size the VAE works in tiles and the model leaves the GPU while it decodes. */
const LARGE_OUTPUT_PIXELS = 3_000_000;
/** Longest zoom accepted at all (ten parts). */
const MAX_UPSCALE_SECONDS = 120;
/** Below this ratio of target to rendered size there is nothing worth upscaling. */
const MIN_UPSCALE_FACTOR = 1.1;

/** SeedVR2 models in order of preference, best first. */
const LARGE_MODELS = [
  "seedvr2_ema_7b_fp16.safetensors",
  "seedvr2_ema_7b_fp8_e4m3fn_mixed_block35_fp16.safetensors",
  "seedvr2_ema_7b-Q4_K_M.gguf",
];
const SMALL_MODELS = [
  "seedvr2_ema_3b_fp16.safetensors",
  "seedvr2_ema_3b_fp8_e4m3fn.safetensors",
  "seedvr2_ema_3b-Q8_0.gguf",
  "seedvr2_ema_3b-Q4_K_M.gguf",
];

export type ZoomUpscaleResult =
  | {
      ok: true;
      zoom: typeof schema.clipZooms.$inferSelect;
      clipId: string;
      trackId: string;
      from: { width: number; height: number };
      to: { width: number; height: number };
      model: string;
      seconds: number;
      /** How many equal parts the zoom was upscaled in. */
      parts: number;
    }
  | { ok: false; error: string; status: 400 | 404 | 500 };

export type UpscaleStage = "rendering" | "uploading" | "upscaling" | "finishing";

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

function comboOptions(spec: unknown): string[] {
  if (!Array.isArray(spec)) return [];
  if (Array.isArray(spec[0])) return spec[0].map(String);
  const opts = (spec[1] as { options?: unknown[] } | undefined)?.options;
  return Array.isArray(opts) ? opts.map(String) : [];
}

interface ServerCapabilities {
  ditModels: string[];
  vaeModels: string[];
  device: string;
  vramGb: number;
}

/** What the ComfyUI server can do, or a user-facing reason it cannot upscale. */
async function probeServer(baseUrl: string): Promise<ServerCapabilities | string> {
  const needed = ["SeedVR2VideoUpscaler", "SeedVR2LoadDiTModel", "SeedVR2LoadVAEModel", "VHS_LoadVideo", "VHS_VideoCombine"];
  const info: Record<string, any> = {};
  try {
    for (const node of needed) {
      const res = await fetch(`${baseUrl}/object_info/${node}`, { signal: AbortSignal.timeout(15000) });
      if (res.ok) Object.assign(info, await res.json());
    }
  } catch {
    return `Could not reach ComfyUI at ${baseUrl}. Check that it is running.`;
  }
  const missing = needed.filter((n) => !info[n]);
  if (missing.length > 0) {
    return (
      `ComfyUI is missing nodes needed for zoom upscaling: ${missing.join(", ")}. ` +
      "Install the ComfyUI-SeedVR2_VideoUpscaler and ComfyUI-VideoHelperSuite custom nodes."
    );
  }
  const ditModels = comboOptions(info.SeedVR2LoadDiTModel.input?.required?.model);
  const vaeModels = comboOptions(info.SeedVR2LoadVAEModel.input?.required?.model);
  const devices = comboOptions(info.SeedVR2LoadDiTModel.input?.required?.device);
  if (ditModels.length === 0 || vaeModels.length === 0) {
    return "ComfyUI has the SeedVR2 nodes but no SeedVR2 models to load.";
  }
  let vramGb = 0;
  try {
    const stats = await (await fetch(`${baseUrl}/system_stats`, { signal: AbortSignal.timeout(10000) })).json();
    vramGb = Math.max(0, ...(stats.devices ?? []).map((d: { vram_total?: number }) => (d.vram_total ?? 0) / 2 ** 30));
  } catch { /* unknown VRAM: fall back to the small model */ }
  return { ditModels, vaeModels, device: devices[0] ?? "cuda:0", vramGb };
}

async function readSetting(key: string): Promise<string | null> {
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.key, key));
  return row?.value?.trim() || null;
}

function pickModel(caps: ServerCapabilities, preferred: string | null): string {
  if (preferred && caps.ditModels.includes(preferred)) return preferred;
  const order = caps.vramGb >= 24 ? [...LARGE_MODELS, ...SMALL_MODELS] : [...SMALL_MODELS, ...LARGE_MODELS];
  return order.find((m) => caps.ditModels.includes(m)) ?? caps.ditModels[0];
}

/** ComfyUI graph: load the video, SeedVR2 to the target short side, save as H.264. */
function buildUpscaleGraph(opts: {
  video: string;
  model: string;
  vae: string;
  device: string;
  shortSide: number;
  frameRate: number;
  batchSize: number;
  /** Trade speed for memory: tiled VAE, and the model moved off the GPU between phases. */
  lowMemory: boolean;
  /** Frame window of the uploaded video to process. A count of 0 means "to the end". */
  skipFrames: number;
  frameCount: number;
}): Record<string, unknown> {
  return {
    "1": {
      class_type: "VHS_LoadVideo",
      inputs: {
        video: opts.video, force_rate: 0, custom_width: 0, custom_height: 0,
        frame_load_cap: opts.frameCount, skip_first_frames: opts.skipFrames, select_every_nth: 1, format: "None",
      },
    },
    "2": {
      class_type: "SeedVR2LoadDiTModel",
      inputs: { model: opts.model, device: opts.device, offload_device: opts.lowMemory ? "cpu" : "none" },
    },
    "3": {
      class_type: "SeedVR2LoadVAEModel",
      inputs: {
        model: opts.vae, device: opts.device,
        encode_tiled: opts.lowMemory, encode_tile_size: 1024, encode_tile_overlap: 128,
        decode_tiled: opts.lowMemory, decode_tile_size: 1024, decode_tile_overlap: 128,
        offload_device: opts.lowMemory ? "cpu" : "none",
      },
    },
    "4": {
      class_type: "SeedVR2VideoUpscaler",
      inputs: {
        image: ["1", 0], dit: ["2", 0], vae: ["3", 0],
        seed: 42, resolution: opts.shortSide, max_resolution: 0,
        batch_size: opts.batchSize, uniform_batch_size: false, color_correction: "lab",
        temporal_overlap: opts.batchSize > 5 ? 2 : 0,
      },
    },
    "5": {
      class_type: "VHS_VideoCombine",
      inputs: {
        images: ["4", 0], frame_rate: opts.frameRate, loop_count: 0,
        filename_prefix: "zoom_upscale", format: "video/h264-mp4",
        pix_fmt: "yuv420p", crf: 12, save_metadata: false, trim_to_audio: false,
        pingpong: false, save_output: false,
      },
    },
  };
}

/**
 * Frames per SeedVR2 batch. Larger batches are steadier frame to frame, but
 * memory grows with frames times output pixels, so a 4K picture gets far
 * fewer than a 1080p one. The node wants 4n+1.
 */
function pickBatchSize(vramGb: number, outputPixels: number): number {
  const megapixelFrames = Math.max(8, vramGb) * 0.5;
  const frames = Math.floor(megapixelFrames / (outputPixels / 1e6));
  return Math.max(1, Math.min(33, Math.floor((frames - 1) / 4) * 4 + 1));
}

function isOutOfMemory(err: unknown): boolean {
  return /out of memory|OutOfMemoryError/i.test(String((err as Error)?.message ?? err));
}

/** ComfyUI reports failures as a JSON dump with tensors and a traceback; keep the one useful line. */
function summarizeComfyError(message: string): string {
  if (/out of memory|OutOfMemoryError/i.test(message)) {
    return "ComfyUI ran out of GPU memory while upscaling, even at the smallest settings. Free memory on the ComfyUI server (other loaded models count) or shorten the zoom, then try again.";
  }
  const m = message.match(/exception_message\\?":\s*\\?"(.*?)(?:\\+n|\\?")/);
  if (m) return `ComfyUI failed while upscaling: ${m[1]}`;
  return message.length > 600 ? `${message.slice(0, 600)}...` : message;
}

/** Ask ComfyUI to drop cached models and free memory before a retry. */
async function freeComfyMemory(baseUrl: string): Promise<void> {
  try {
    await fetch(`${baseUrl}/free`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: AbortSignal.timeout(15000),
    });
  } catch { /* best effort */ }
}

function removeFile(path: string) {
  try { if (existsSync(path)) unlinkSync(path); } catch { /* best effort */ }
}

/** Track directly above `below`, reused across zooms. Lower order = foreground. */
async function ensureUpscaleTrack(projectId: string, below: typeof schema.tracks.$inferSelect): Promise<string> {
  const belowOrder = below.order ?? 0;
  const [existing] = await db.select().from(schema.tracks)
    .where(and(eq(schema.tracks.projectId, projectId), eq(schema.tracks.name, UPSCALE_TRACK_NAME)));
  if (existing && (existing.order ?? 0) < belowOrder) return existing.id;

  const now = new Date().toISOString();
  const shifted = await db.select().from(schema.tracks)
    .where(and(eq(schema.tracks.projectId, projectId), gte(schema.tracks.order, belowOrder)));
  for (const t of shifted) {
    await db.update(schema.tracks).set({ order: (t.order ?? 0) + 1, updatedAt: now }).where(eq(schema.tracks.id, t.id));
  }
  if (existing) {
    await db.update(schema.tracks).set({ order: belowOrder, updatedAt: now }).where(eq(schema.tracks.id, existing.id));
    return existing.id;
  }
  const id = newId();
  await db.insert(schema.tracks).values({
    id, projectId, name: UPSCALE_TRACK_NAME, type: "video", order: belowOrder,
    color: "#14b8a6", createdAt: now, updatedAt: now,
  });
  return id;
}

/** Drop the upscaled clip attached to a zoom, if any. The zoom itself stays. */
export async function removeZoomUpscale(zoomId: string): Promise<boolean> {
  const [zoom] = await db.select().from(schema.clipZooms).where(eq(schema.clipZooms.id, zoomId));
  if (!zoom) return false;
  if (zoom.upscaledClipId) {
    await db.delete(schema.clips).where(eq(schema.clips.id, zoom.upscaledClipId));
  }
  await db.update(schema.clipZooms)
    .set({ upscaledClipId: null, updatedAt: new Date().toISOString() })
    .where(eq(schema.clipZooms.id, zoomId));
  return true;
}

export async function upscaleZoom(
  zoomId: string,
  onStage?: (stage: UpscaleStage, part?: { index: number; count: number }) => void,
  signal?: AbortSignal,
): Promise<ZoomUpscaleResult> {
  const startedAt = Date.now();
  const [zoom] = await db.select().from(schema.clipZooms).where(eq(schema.clipZooms.id, zoomId));
  if (!zoom) return { ok: false, error: "zoom not found", status: 404 };
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, zoom.clipId));
  if (!clip) return { ok: false, error: "clip not found", status: 404 };
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, clip.trackId));
  if (!track) return { ok: false, error: "track not found", status: 404 };
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, track.projectId));
  if (!project) return { ok: false, error: "project not found", status: 404 };

  if ((clip.speedRampIn || 0) > 0 || (clip.speedRampOut || 0) > 0) {
    return { ok: false, error: "Zoom upscaling does not support clips with speed ramps yet.", status: 400 };
  }
  const span = zoom.endTime - zoom.startTime;
  if (!(span > 0.1)) return { ok: false, error: "zoom is too short to upscale", status: 400 };
  if (span > MAX_UPSCALE_SECONDS) {
    return {
      ok: false, status: 400,
      error: `This zoom lasts ${span.toFixed(1)}s. Upscaling handles up to ${MAX_UPSCALE_SECONDS}s; shorten the zoom or split it.`,
    };
  }

  const config = await getComfyConfig();
  if (!config.baseUrl) {
    return { ok: false, error: "ComfyUI is not configured. Set its address in Settings first.", status: 400 };
  }
  const baseUrl = config.baseUrl;

  // The span of source the zoom covers becomes a clip of its own, so the
  // zoom starts at 0 in it. Speed, flips, rotation and reverse are baked in.
  const timing: ZoomClipTiming = {
    trimStart: clip.trimStart || 0,
    trimEnd: clip.trimEnd || clip.duration || 0,
    speed: clip.speed || 1,
    reverse: !!clip.reverse,
    flipH: !!clip.flipH,
    flipV: !!clip.flipV,
    rotation: clip.rotation ?? 0,
  };
  const srcA = clipOutputToSourceTime(zoom.startTime, timing);
  const srcB = clipOutputToSourceTime(zoom.endTime, timing);
  const subTiming: ZoomClipTiming = { ...timing, trimStart: Math.min(srcA, srcB), trimEnd: Math.max(srcA, srcB) };
  const regions = zoomRowsToRegions([{ ...zoom, startTime: 0, endTime: span }], subTiming);

  let peakScale = 1;
  for (let t = 0; t <= span; t += 1 / 30) peakScale = Math.max(peakScale, evaluateZoomAt(regions, t).scale);

  // Sizes: what the frame looks like on screen, how many real pixels the
  // deepest zoom has, and how many the project shows it at.
  const sideways = Math.abs(((clip.rotation ?? 0) % 180 + 180) % 180 - 90) < 1;
  let rawW = clip.width || 0;
  let rawH = clip.height || 0;
  if (!rawW || !rawH) {
    const probed = await getMediaInfo(getFilePath(clip.filePath));
    rawW = probed.width || 0;
    rawH = probed.height || 0;
  }
  if (!rawW || !rawH) return { ok: false, error: "clip has no video dimensions", status: 400 };
  const shownW = sideways ? rawH : rawW;
  const shownH = sideways ? rawW : rawH;
  const [projW, projH] = (project.resolution || "1920x1080").split("x").map(Number);
  const boxW = projW * (clip.canvasWidth ?? 100) / 100;
  const boxH = projH * (clip.canvasHeight ?? 100) / 100;
  const fit = Math.min(boxW / shownW, boxH / shownH);
  const target = { width: even(shownW * fit), height: even(shownH * fit) };
  const native = { width: even(shownW / peakScale), height: even(shownH / peakScale) };
  if (target.width / native.width < MIN_UPSCALE_FACTOR) {
    return {
      ok: false, status: 400,
      error:
        `No upscaling needed: at ${peakScale.toFixed(1)}x this zoom still has ${native.width}x${native.height} real pixels ` +
        `for a ${target.width}x${target.height} picture, so the export is already sharp.`,
    };
  }

  const caps = await probeServer(baseUrl);
  if (typeof caps === "string") return { ok: false, error: caps, status: 400 };
  const model = pickModel(caps, await readSetting("zoomUpscaleModel"));
  const frameRate = project.frameRate || 30;

  const uploads = getUploadsDir();
  const renderPath = resolve(uploads, `zoom_src_${newId()}.mp4`);
  const downloaded: string[] = [];
  let parts = 1;
  try {
    onStage?.("rendering");
    const rendered = await composeTimeline({
      resolution: native,
      frameRate,
      duration: span,
      crf: 12,
      audioClips: [],
      videoClips: [{
        filePath: getFilePath(clip.filePath),
        offset: 0,
        trimStart: subTiming.trimStart,
        trimEnd: subTiming.trimEnd,
        duration: clip.duration || 0,
        speed: clip.speed || 1,
        flipH: !!clip.flipH,
        flipV: !!clip.flipV,
        rotation: clip.rotation ?? 0,
        reverse: !!clip.reverse,
        zooms: regions,
      }],
    }, renderPath);
    if (!rendered.success) {
      return { ok: false, error: `Could not render the zoomed span: ${rendered.error?.slice(-400)}`, status: 500 };
    }

    onStage?.("uploading");
    const uploadedName = await uploadVideo(baseUrl, renderPath);

    // One upload, then one ComfyUI run per part, each reading its own window
    // of frames. Runs go one at a time so only one part is in memory.
    const totalFrames = Math.max(1, Math.round(span * frameRate));
    const outputPixels = target.width * target.height;
    const partSeconds = Math.max(
      MIN_PART_SECONDS,
      Math.min(MAX_PART_SECONDS, MAX_PART_SECONDS * PART_REFERENCE_PIXELS / outputPixels),
    );
    parts = Math.ceil(span / partSeconds);
    const framesPerPart = Math.ceil(totalFrames / parts);
    let batchSize = pickBatchSize(caps.vramGb, outputPixels);
    let lowMemory = outputPixels > LARGE_OUTPUT_PIXELS;
    for (let i = 0; i < parts; i++) {
      onStage?.("upscaling", { index: i + 1, count: parts });
      // On an out-of-memory failure, free what ComfyUI has cached and go
      // again with a smaller batch, down to one frame at a time.
      for (;;) {
        const graph = buildUpscaleGraph({
          video: uploadedName,
          model,
          vae: caps.vaeModels[0],
          device: caps.device,
          shortSide: Math.min(target.width, target.height),
          frameRate,
          batchSize,
          lowMemory,
          skipFrames: i * framesPerPart,
          // The last part takes whatever is left, so a frame-count rounding
          // difference in the render cannot drop or repeat frames.
          frameCount: i === parts - 1 ? 0 : framesPerPart,
        });
        try {
          const promptId = await queueWorkflow(baseUrl, graph);
          const output = await pollForCompletion(baseUrl, promptId, "5", 60 * 60 * 1000, signal);
          downloaded.push(await downloadResult(baseUrl, output));
          break;
        } catch (err) {
          if (!isOutOfMemory(err) || (lowMemory && batchSize <= 1)) throw err;
          console.warn(`[zoom-upscale] out of memory at batch ${batchSize}, retrying smaller`);
          await freeComfyMemory(baseUrl);
          batchSize = lowMemory ? (batchSize > 5 ? 5 : 1) : Math.min(batchSize, 13);
          lowMemory = true;
        }
      }
    }

    // Join the parts and conform to the exact target size and frame rate, so
    // the clip covers the original pixel for pixel and plays in the preview.
    onStage?.("finishing");
    const finalName = `zoom_upscaled_${newId()}.mp4`;
    const finalPath = resolve(uploads, finalName);
    const conformed = await runFFmpeg([
      "-y", ...downloaded.flatMap((name) => ["-i", resolve(uploads, name)]),
      "-filter_complex",
      `${downloaded.map((_, i) => `[${i}:v]`).join("")}concat=n=${downloaded.length}:v=1:a=0,` +
        `scale=${target.width}:${target.height}:flags=lanczos,setsar=1,fps=${frameRate}`,
      "-t", span.toFixed(4), "-an",
      "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      finalPath,
    ]);
    if (!conformed.success) {
      return { ok: false, error: `Could not finish the upscaled video: ${conformed.error?.slice(-400)}`, status: 500 };
    }

    // Replace any earlier upscale of this zoom, then place the new clip.
    if (zoom.upscaledClipId) await db.delete(schema.clips).where(eq(schema.clips.id, zoom.upscaledClipId));
    const trackId = await ensureUpscaleTrack(project.id, track);
    const info = await getMediaInfo(finalPath);
    const clipId = newId();
    const now = new Date().toISOString();
    await db.insert(schema.clips).values({
      id: clipId,
      trackId,
      type: "video",
      filePath: finalName,
      fileName: `Upscaled zoom (${clip.fileName})`,
      duration: info.duration,
      trimStart: 0,
      trimEnd: info.duration,
      offset: (clip.offset || 0) + zoom.startTime,
      order: 0,
      width: info.width,
      height: info.height,
      frameRate: info.frameRate,
      codec: info.videoCodec,
      thumbnailsPath: await generateThumbnails(clipId, finalPath, info.duration),
      canvasX: clip.canvasX,
      canvasY: clip.canvasY,
      canvasWidth: clip.canvasWidth,
      canvasHeight: clip.canvasHeight,
      createdAt: now,
      updatedAt: now,
    });
    await db.update(schema.clipZooms).set({ upscaledClipId: clipId, updatedAt: now }).where(eq(schema.clipZooms.id, zoomId));
    const [updated] = await db.select().from(schema.clipZooms).where(eq(schema.clipZooms.id, zoomId));
    return {
      ok: true, zoom: updated, clipId, trackId, from: native, to: target, model,
      seconds: Math.round((Date.now() - startedAt) / 1000),
      parts,
    };
  } catch (err) {
    return { ok: false, error: summarizeComfyError((err as Error).message), status: 500 };
  } finally {
    removeFile(renderPath);
    for (const name of downloaded) removeFile(resolve(uploads, name));
  }
}
