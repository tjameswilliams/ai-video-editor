import type { ToolHandler } from "../types";
import { pluginRegistry } from "../plugins/registry";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { getFilePath, getMediaInfo } from "../video";
import { extractFrameAtTime } from "../sceneDetection";
import { resolve } from "path";
import { getUploadsDir } from "../config";
import { existsSync, mkdirSync } from "fs";
import { newId } from "../nanoid";

function getFrameCacheDir(): string {
  const dir = resolve(getUploadsDir(), ".framecache");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export const generationTools: Record<string, ToolHandler> = {
  generate_video: async (args) => {
    const plugin = pluginRegistry.getVideoGenerator();
    if (!plugin) return { success: false, result: "No video generation plugin configured" };

    // Resolve start_frame path — handle upload URLs, relative paths, and absolute paths
    let startFrame = args.start_frame as string | undefined;
    if (startFrame) {
      // Strip /api/uploads/ prefix if it's a chat attachment URL
      if (startFrame.startsWith("/api/uploads/")) startFrame = getFilePath(startFrame.replace("/api/uploads/", ""));
      else if (!startFrame.startsWith("/")) startFrame = getFilePath(startFrame);
    }

    // If source_clip_id provided, extract last frame for I2V
    if (args.source_clip_id && !startFrame) {
      const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, args.source_clip_id as string));
      if (clip) {
        const filePath = getFilePath(clip.filePath);
        const info = await getMediaInfo(filePath);
        const frameTime = Math.max(0, info.duration - 0.1);
        const frameName = `lastframe_${newId()}.jpg`;
        const framePath = resolve(getFrameCacheDir(), frameName);
        const extractResult = await extractFrameAtTime(filePath, frameTime, framePath);
        if (extractResult.success) {
          startFrame = framePath;
        }
      }
    }

    const result = await plugin.generateVideo({
      prompt: args.prompt as string,
      negativePrompt: args.negative_prompt as string | undefined,
      width: args.width as number | undefined,
      height: args.height as number | undefined,
      frames: args.frames as number | undefined,
      fps: args.fps as number | undefined,
      startFrame,
      endFrame: args.end_frame as string | undefined,
      seed: args.seed as number | undefined,
      workflowId: args.workflow_id as string | undefined,
    });

    return { success: result.success, result: result.success ? { filePath: result.filePath } : result.error };
  },

  generate_image: async (args) => {
    const pluginId = args.plugin as string | undefined;
    const plugin = pluginRegistry.getImageGenerator(pluginId);
    if (!plugin) return { success: false, result: `No image generation plugin configured${pluginId ? ` (requested: ${pluginId})` : ""}` };

    let inputImage = args.input_image as string | undefined;
    if (inputImage) {
      if (inputImage.startsWith("/api/uploads/")) inputImage = getFilePath(inputImage.replace("/api/uploads/", ""));
      else if (!inputImage.startsWith("/")) inputImage = getFilePath(inputImage);
    }

    const result = await plugin.generateImage({
      prompt: args.prompt as string,
      negativePrompt: args.negative_prompt as string | undefined,
      width: args.width as number | undefined,
      height: args.height as number | undefined,
      seed: args.seed as number | undefined,
      inputImage,
      workflowId: args.workflow_id as string | undefined,
    });

    return { success: result.success, result: result.success ? { filePath: result.filePath } : result.error };
  },

  generate_audio: async (args) => {
    const plugin = pluginRegistry.getAudioGenerator();
    if (!plugin) return { success: false, result: "No audio generation plugin configured" };

    const result = await plugin.generateAudio({
      prompt: args.prompt as string,
      tags: args.tags as string | undefined,
      lyrics: args.lyrics as string | undefined,
      duration: args.duration as number | undefined,
      seed: args.seed as number | undefined,
      workflowId: args.workflow_id as string | undefined,
    });

    return { success: result.success, result: result.success ? { filePath: result.filePath } : result.error };
  },

  run_fflf_workflow: async (args) => {
    const plugin = pluginRegistry.getVideoGenerator();
    if (!plugin) return { success: false, result: "No video generation plugin configured" };

    let startFrame = args.start_frame as string;
    // If a clip ID is provided, extract its last frame
    if (args.source_clip_id) {
      const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, args.source_clip_id as string));
      if (clip) {
        const filePath = getFilePath(clip.filePath);
        const info = await getMediaInfo(filePath);
        const frameName = `lastframe_${newId()}.jpg`;
        const framePath = resolve(getFrameCacheDir(), frameName);
        const extractResult = await extractFrameAtTime(filePath, Math.max(0, info.duration - 0.1), framePath);
        if (extractResult.success) startFrame = framePath;
      }
    }

    const result = await plugin.generateVideo({
      prompt: args.prompt as string,
      startFrame,
      endFrame: args.end_frame as string | undefined,
      frames: args.frames as number | undefined,
      fps: args.fps as number | undefined,
    });

    return { success: result.success, result: result.success ? { filePath: result.filePath } : result.error };
  },

  extract_last_frame: async (args) => {
    const clipId = args.clip_id as string;
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };

    const filePath = getFilePath(clip.filePath);
    const info = await getMediaInfo(filePath);
    const frameTime = args.time !== undefined ? (args.time as number) : Math.max(0, info.duration - 0.1);

    const frameName = `frame_${newId()}.jpg`;
    const framePath = resolve(getUploadsDir(), frameName);

    const extractResult = await extractFrameAtTime(filePath, frameTime, framePath);
    if (!extractResult.success) {
      return { success: false, result: `Frame extraction failed: ${extractResult.error}` };
    }

    return { success: true, result: { filePath: frameName, time: frameTime } };
  },
};
