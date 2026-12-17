/**
 * Regression: when the LLM passes `source_audio_clip_id` to generate_video for a
 * trimmed segment (e.g. one slice of a music track produced by split_clip), the
 * tool must hand the IA2V plugin a file containing ONLY that segment's audio -
 * not the original full source. Without this, every music-video segment animates
 * to the opening of the song because ComfyUI's audio loader reads `audio_duration`
 * seconds from offset 0 of whatever file it gets.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import {
  createTestProject, createTestTrack, createTestClip, db, schema, eq,
} from "../../../__tests__/testHelper";
import { generationTools } from "../generation";
import { pluginRegistry } from "../../plugins/registry";
import type { VideoGeneratorPlugin, VideoGenerationParams, GenerationResult } from "../../plugins/types";
import { getUploadsDir } from "../../config";

let scratch: string;
let ffmpegPath: string;
let ffprobePath: string;
let projectId: string;
let trackId: string;
let audioFileName: string;

// Capture-only fake plugin: records the params it would have generated against,
// so we can probe the audio file the tool actually handed downstream.
const captured: { params: VideoGenerationParams | null } = { params: null };
const fakePlugin: VideoGeneratorPlugin = {
  manifest: { id: "test-capture", name: "Test Capture", version: "1", type: "video-generator", description: "" },
  initialize: async () => {},
  generateVideo: async (params: VideoGenerationParams): Promise<GenerationResult> => {
    captured.params = params;
    return { success: true, filePath: "/tmp/fake.mp4" };
  },
  getConfigSchema: () => ({ properties: {} }),
  healthCheck: async () => true,
};

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "gen-tool-test-"));
  const { default: ffmpegStatic } = await import("ffmpeg-static");
  ffmpegPath = ffmpegStatic as unknown as string;
  const { default: ffprobeStatic } = await import("ffprobe-static");
  ffprobePath = (ffprobeStatic as { path: string }).path;

  // 30-second sine tone at 440Hz, written into the uploads dir so getFilePath() resolves it.
  audioFileName = `gen_test_${Date.now()}.wav`;
  const audioPath = join(getUploadsDir(), audioFileName);
  spawnSync(ffmpegPath, [
    "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
    "-c:a", "pcm_s16le", audioPath,
  ]);

  projectId = await createTestProject("Generation Tool Test");
  trackId = await createTestTrack(projectId, { name: "Audio", type: "audio" });

  pluginRegistry.registerVideoGenerator(fakePlugin);
  // Force the fake to be the default for this test file - without this,
  // getVideoGenerator() returns the ComfyUI plugin (registered first at
  // module load) and the call fails because no ComfyUI server is running.
  // We restore the previous default in afterAll.
  (pluginRegistry as unknown as { defaultVideoGenerator: string }).defaultVideoGenerator = "test-capture";
});

afterAll(async () => {
  await db.delete(schema.clips).where(eq(schema.clips.trackId, trackId));
  await rm(scratch, { recursive: true, force: true });
  (pluginRegistry as unknown as { defaultVideoGenerator: string }).defaultVideoGenerator = "comfyui-video";
});

function probeDuration(path: string): number {
  const probe = spawnSync(ffprobePath, [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1", path,
  ]);
  return parseFloat(probe.stdout.toString().trim());
}

describe("generate_video source_audio_clip_id segment extraction", () => {
  test("trimmed segment hands the plugin a sliced audio file, NOT the full source", async () => {
    // Two segments of the same 30s source: [0, 10) and [18.4, 33.4) - but our
    // source is only 30s, so use [18, 30) for the second one.
    const seg1Id = await createTestClip(trackId, {
      type: "audio", filePath: audioFileName, fileName: audioFileName,
      duration: 30, trimStart: 0, trimEnd: 10, offset: 0,
    });
    const seg2Id = await createTestClip(trackId, {
      type: "audio", filePath: audioFileName, fileName: audioFileName,
      duration: 30, trimStart: 18, trimEnd: 30, offset: 10,
    });

    captured.params = null;
    const r1 = await generationTools.generate_video({
      prompt: "scene 1", source_audio_clip_id: seg1Id, start_frame: "/tmp/anything.jpg",
    }, projectId);
    expect(r1.success).toBe(true);
    const seg1Path = captured.params!.sourceAudio!;
    const seg1Dur = probeDuration(seg1Path);
    expect(seg1Dur, `seg1 duration should be ~10s, got ${seg1Dur}`).toBeGreaterThan(9.5);
    expect(seg1Dur).toBeLessThan(10.5);
    expect(captured.params!.audioDuration, "audioDuration auto-derived from segment").toBeCloseTo(10, 1);

    captured.params = null;
    const r2 = await generationTools.generate_video({
      prompt: "scene 2", source_audio_clip_id: seg2Id, start_frame: "/tmp/anything.jpg",
    }, projectId);
    expect(r2.success).toBe(true);
    const seg2Path = captured.params!.sourceAudio!;
    expect(seg2Path, "different segment must yield a different file path").not.toBe(seg1Path);
    const seg2Dur = probeDuration(seg2Path);
    expect(seg2Dur, `seg2 duration should be ~12s, got ${seg2Dur}`).toBeGreaterThan(11.5);
    expect(seg2Dur).toBeLessThan(12.5);
    expect(captured.params!.audioDuration).toBeCloseTo(12, 1);
  }, 60_000);

  test("untrimmed clip passes the source file directly without re-encoding", async () => {
    const fullId = await createTestClip(trackId, {
      type: "audio", filePath: audioFileName, fileName: audioFileName,
      duration: 30, trimStart: 0, trimEnd: 30, offset: 0,
    });

    captured.params = null;
    const result = await generationTools.generate_video({
      prompt: "full song",
      source_audio_clip_id: fullId,
      start_frame: "/tmp/anything.jpg",
      audio_duration: 30,
    }, projectId);
    expect(result.success).toBe(true);
    // Untrimmed → no segment extraction, hand the source path through as-is.
    expect(captured.params!.sourceAudio).toBe(join(getUploadsDir(), audioFileName));
  }, 60_000);
});
