import { WORKFLOW_SKILL_TOOL_DEFINITIONS, COMFY_DIRECT_TOOL_DEFINITIONS } from "./tools/comfyDirectDefs";
import { db, schema } from "../db/client";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import {
  detectProvider,
  anthropicChat,
  anthropicStream,
  type OAIMessage,
  type OAITool,
} from "./llmAnthropic";
import { openaiResponsesStream } from "./llmOpenAIResponses";

type MessageContent =
  | string
  | Array<
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string } }
    >;

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: MessageContent;
  tool_calls?: ToolCallRequest[];
  tool_call_id?: string;
}

interface ToolCallRequest {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

interface LLMConfig {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  /** "auto" | "anthropic" | "openai" - auto routes by base URL. */
  provider: string;
}

// Models that have rejected image_url content during this process. Once a model
// proves it can't accept vision parts, we describe images to text up-front on
// later turns instead of shipping ~1MB of base64 only to 400 every time. Reset
// on restart (cheap to re-learn) and keyed by model name, not provider.
const visionUnsupportedModels = new Set<string>();

export function markModelVisionUnsupported(model: string): void {
  if (model) visionUnsupportedModels.add(model);
}

export function isModelVisionUnsupported(model: string): boolean {
  return !!model && visionUnsupportedModels.has(model);
}

/**
 * True when an LLM error indicates the model can't accept image/vision content
 * (as opposed to a transient/connectivity 400). Text-only OpenAI-compatible
 * endpoints phrase this differently: some reject the `image_url` content
 * variant by name, DeepSeek v4 says "This model does not support image", and
 * others use "image input is not supported" style wording.
 */
export function isImageRejectionError(message: string): boolean {
  return (
    /image_url/i.test(message) ||
    /unknown variant\s+`?image/i.test(message) ||
    /does not support (image|vision)/i.test(message) ||
    /(image|vision)s?\s+(input\s+|content\s+)?(is|are)?\s*not\s+supported/i.test(message)
  );
}

export async function getLLMConfig(): Promise<LLMConfig> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return {
    apiBaseUrl: map.apiBaseUrl || "http://localhost:11434/v1",
    apiKey: map.apiKey || "ollama",
    model: map.model || "llama3.2",
    temperature: parseFloat(map.temperature || "0.7"),
    maxOutputTokens: parseInt(map.maxOutputTokens || "16384"),
    provider: map.provider || "auto",
  };
}

/**
 * Optional override for code-generation tasks (currently the custom-
 * infographic authoring loop). Mirrors the vision config: setting only
 * `authoringModel` swaps the model on the same provider; setting URL/key
 * too lets you point authoring at a totally different provider - useful
 * because thinking-tuned models like Kimi-k2.6 are great at the planning
 * agent layer but burn minutes of CoT when asked to generate code.
 *
 * Falls through to the main LLM config when fields are blank, so leaving
 * everything empty preserves existing behavior.
 */
export async function getAuthoringLLMConfig(): Promise<{
  model: string;
  apiBaseUrl?: string;
  apiKey?: string;
}> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  return {
    model: map.authoringModel || map.model || "llama3.2",
    apiBaseUrl: map.authoringApiBaseUrl || undefined,
    apiKey: map.authoringApiKey || undefined,
  };
}

/**
 * Sub-agent delegation master switch. A single global boolean (mirrors the
 * sister project's design): when off, the delegate_* tools are hidden and the
 * orchestrator behaves exactly as before. Each sub-agent type still layers its
 * own optional LLM config on top of the main config (see getSubAgentConfigOverride).
 */
export async function getSubAgentsEnabled(): Promise<boolean> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  // Default ON: delegation is the intended out-of-box experience. The
  // Settings checkbox writes an explicit "false" to opt out.
  return map.subAgentsEnabled !== "false";
}

/**
 * Build a Partial<LLMConfig> override for a sub-agent from settings keyed by
 * `<prefix>Model` / `<prefix>ApiBaseUrl` / `<prefix>ApiKey` / `<prefix>Provider`.
 * Only non-empty fields are returned, so streamChat merges them over the main
 * config - i.e. blank fields inherit the main model/endpoint/key. This is the
 * same fall-through shape as getAuthoringLLMConfig.
 */
export async function getSubAgentConfigOverride(prefix: string): Promise<Partial<LLMConfig>> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  const override: Partial<LLMConfig> = {};
  if (map[`${prefix}Model`]) override.model = map[`${prefix}Model`];
  if (map[`${prefix}ApiBaseUrl`]) override.apiBaseUrl = map[`${prefix}ApiBaseUrl`];
  if (map[`${prefix}ApiKey`]) override.apiKey = map[`${prefix}ApiKey`];
  if (map[`${prefix}Provider`]) override.provider = map[`${prefix}Provider`];
  return override;
}

/**
 * Optional user-supplied system prompt. `systemPrompt` for the main agent;
 * `<prefix>SystemPrompt` (e.g. `genPromptSystemPrompt`, `analysisSystemPrompt`,
 * `clipHuntSystemPrompt`) for sub-agents. Returns null when unset/blank so
 * callers fall back to their built-in prompt.
 */
export async function getCustomSystemPrompt(prefix?: string): Promise<string | null> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  const value = (map[prefix ? `${prefix}SystemPrompt` : "systemPrompt"] || "").trim();
  return value.length > 0 ? value : null;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * True for api.openai.com itself, which is served through the Responses API
 * (see llmOpenAIResponses.ts). Other OpenAI-compat providers (Ollama,
 * OpenRouter, LiteLLM, vLLM, LMStudio) stay on /chat/completions.
 */
function isOpenAIEndpoint(apiBaseUrl: string): boolean {
  return /(^|\/\/)([^/]*\.)?openai\.com(\/|$)/i.test(apiBaseUrl);
}

/**
 * Build the full /chat/completions URL from a user-supplied base. If the base
 * is a bare host (no path beyond `/`), inject `/v1` - LMStudio rejects
 * `POST /chat/completions` with "Unexpected endpoint or method" and only
 * answers on `/v1/chat/completions`. Other OpenAI-compatible servers (Ollama,
 * OpenAI, DeepSeek, vLLM) all accept the `/v1`-prefixed path too, so this is
 * safe to apply uniformly.
 */
function buildChatCompletionsUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    if (u.pathname === "" || u.pathname === "/") {
      return `${trimmed}/v1/chat/completions`;
    }
  } catch {
    // Fall through to the naive concat if URL parsing fails.
  }
  return `${trimmed}/chat/completions`;
}

export async function getContextWindowSize(): Promise<number> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;

  if (map.contextWindow) {
    const val = parseInt(map.contextWindow);
    if (val > 0) return val;
  }

  if (map.maxTokens) {
    const val = parseInt(map.maxTokens);
    if (val > 8192) return val;
  }

  return 128000;
}

export async function summarizeConversation(
  messages: Array<{ role: string; content: string }>
): Promise<string> {
  const conversationText = messages
    .map((m) => `[${m.role}]: ${m.content}`)
    .join("\n\n");

  const result = await chatCompletion([
    {
      role: "system",
      content: `You are a conversation summarizer. Produce a concise summary of the following conversation that captures:
- Key video editing operations performed (clips added, tracks created, effects applied, etc.)
- Tracks and clips created or modified with their names and IDs if mentioned
- User preferences for video processing and workflow
- Current project state and what was being worked on
- Any planned next steps

Format as a brief but complete summary that would let someone continue the conversation seamlessly. Keep it under 500 words.`,
    },
    {
      role: "user",
      content: conversationText,
    },
  ]);

  return (
    result?.choices?.[0]?.message?.content ||
    "Previous conversation was summarized but details could not be extracted."
  );
}

export function getToolDefinitions() {
  return [
    {
      type: "function" as const,
      function: {
        name: "get_project_status",
        description: "Get the current project status: all tracks, their clips, durations, and positions.",
        parameters: {
          type: "object",
          properties: {
            project_id: { type: "string", description: "Project ID (uses current if omitted)" },
          },
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "get_clip_info",
        description: "Get detailed info about a specific clip including metadata, trim points, and position.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "get_timeline_overview",
        description: "Get a bird's-eye view of the entire timeline showing all tracks, clips, gaps, and overlaps.",
        parameters: {
          type: "object",
          properties: {},
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "add_clip",
        description: "Import a file as a new clip on a track. If no track is specified, creates a new track.",
        parameters: {
          type: "object",
          properties: {
            file_path: { type: "string", description: "Path to the media file (relative to uploads/)" },
            track_id: { type: "string", description: "Track to add clip to (creates new if omitted)" },
            track_name: { type: "string", description: "Name for new track (if creating)" },
            track_type: { type: "string", enum: ["video", "audio"], description: "Type of track to create" },
            offset: { type: "number", description: "Timeline position in seconds (default: 0)" },
          },
          required: ["file_path"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "split_clip",
        description: "Split a clip at a specific time point, creating two clips.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            time: { type: "number", description: "Time within the clip (relative to clip start) to split at" },
          },
          required: ["clip_id", "time"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "trim_clip",
        description: "Set the in/out points of a clip (non-destructive trim).",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            trim_start: { type: "number", description: "New in-point within the source file (seconds)" },
            trim_end: { type: "number", description: "New out-point within the source file (seconds)" },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "move_clip",
        description: "Move a clip to a new position on the timeline.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            offset: { type: "number", description: "New timeline position in seconds" },
            track_id: { type: "string", description: "Move to a different track (optional)" },
          },
          required: ["clip_id", "offset"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "close_track_gaps",
        description: "Pack all clips on a track end to end in start-time order, removing gaps and overlaps left by trimming. The first clip stays where it is unless start_time is given.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            start_time: { type: "number", description: "Timeline position for the first clip (default: its current position)" },
          },
          required: ["track_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delete_clip",
        description: "Remove a clip from the timeline.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "duplicate_clip",
        description: "Create a copy of a clip.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            offset: { type: "number", description: "Timeline position for the copy" },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "add_track",
        description: "Create a new empty track.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string" },
            type: { type: "string", enum: ["video", "audio"] },
          },
          required: ["name", "type"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delete_track",
        description: "Delete a track and all its clips.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
          },
          required: ["track_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "rename_track",
        description: "Rename a track.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            name: { type: "string" },
          },
          required: ["track_id", "name"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "reorder_tracks",
        description: "Reorder tracks. Provide all track IDs in desired order.",
        parameters: {
          type: "object",
          properties: {
            track_ids: { type: "array", items: { type: "string" } },
          },
          required: ["track_ids"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_track_volume",
        description: "Set the volume for a track (0.0 to 2.0).",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            volume: { type: "number" },
          },
          required: ["track_id", "volume"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_track_enabled",
        description: "Enable or disable a track. Disabling mutes audio AND hides video in one call. Use this when the user wants to turn off a track entirely.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            enabled: { type: "boolean", description: "true = unmuted + visible, false = muted + hidden" },
          },
          required: ["track_id", "enabled"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_track_mute",
        description: "Mute or unmute a track's audio only (does not affect visibility).",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            muted: { type: "boolean" },
          },
          required: ["track_id", "muted"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_track_visibility",
        description: "Show or hide a video track.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            visible: { type: "boolean" },
          },
          required: ["track_id", "visible"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_track_backdrop",
        description: "Apply a track-level visual treatment to every video clip on a track so infographics placed on higher tracks read more clearly. Presets: 'mute' (desaturate + dim), 'mono' (grayscale), 'dim' (darken), 'blur' (defocus), 'tint' (color wash - uses `color`), 'none' (clear). Intensity 0..1 controls strength.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            effect: { type: "string", enum: ["none", "mute", "mono", "dim", "blur", "tint"] },
            intensity: { type: "number", description: "0..1, default 0.5" },
            color: { type: "string", description: "Hex color for the 'tint' preset." },
          },
          required: ["track_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_track_effect",
        description: "Apply a GPU effect to every video clip on a track, or tune/disable it (same effects and parameters as set_clip_effect: color_correction, look, region, glitch, old_film, duotone, posterize, halftone, motion, letterbox, compression, chromatic_aberration, vhs, crt, chroma_key). Clips that enable the same effect themselves keep their own settings. Use this for a whole-video look such as 'make the whole thing look like an old VHS tape'.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string", description: "The video track ID" },
            effect: { type: "string", enum: ["chromatic_aberration", "vhs", "crt", "chroma_key", "color_correction", "look", "region", "glitch", "old_film", "duotone", "posterize", "halftone", "motion", "letterbox", "compression"], description: "Which effect to change" },
            enabled: { type: "boolean", description: "Switch the effect on or off. Defaults to true when any parameter is given." },
            amount: { type: "number", description: "chromatic_aberration: 0..1 red/blue fringe strength (default 0.3)" },
            angle: { type: "number", description: "chromatic_aberration: fringe direction in degrees, 0 = horizontal" },
            grain: { type: "number", description: "vhs: 0..1 film grain (default 0.5)" },
            bleed: { type: "number", description: "vhs: 0..1 color bleed and tape wash (default 0.5)" },
            tracking: { type: "number", description: "vhs: 0..1 row jitter and drifting tracking static (default 0.3)" },
            intensity: { type: "number", description: "crt: 0..1 scan line, vignette and flicker strength (default 0.6)" },
            tint: { type: "number", description: "crt: 0..1 how far toward green phosphor (default 0.8)" },
            color: { type: "string", description: "chroma_key: key color as hex (default #00ff00)" },
            similarity: { type: "number", description: "chroma_key: 0..1 match tolerance (default 0.3)" },
            blend: { type: "number", description: "chroma_key: 0..1 edge softness (default 0.05)" },
            exposure: { type: "number", description: "color_correction: -1..1" },
            contrast: { type: "number", description: "color_correction: -1..1" },
            saturation: { type: "number", description: "color_correction: -1..1 (-1 = grayscale)" },
            temperature: { type: "number", description: "color_correction: -1 (cool) .. 1 (warm)" },
            color_tint: { type: "number", description: "color_correction: -1 (green) .. 1 (magenta)" },
            vignette: { type: "number", description: "color_correction: 0..1" },
            preset: { type: "string", enum: ["tealOrange", "vintage", "faded", "bwContrast", "cinematic"], description: "look: named grade" },
            strength: { type: "number", description: "look: 0..1 mix (default 1)" },
            mode: { type: "string", enum: ["blur", "pixelate"], description: "region: how to obscure the rectangle (default pixelate)" },
            x: { type: "number", description: "region: left edge as % of frame from the left (default 35)" },
            y: { type: "number", description: "region: top edge as % of frame from the top (default 35)" },
            width: { type: "number", description: "region: width as % of frame (default 30)" },
            height: { type: "number", description: "region: height as % of frame (default 30)" },
            blocks: { type: "number", description: "glitch: 0..1 block corruption (default 0.5); amount = 0..1 overall glitch strength" },
            sepia: { type: "number", description: "old_film: 0..1" },
            scratches: { type: "number", description: "old_film: 0..1 scratches and dust" },
            flicker: { type: "number", description: "old_film: 0..1" },
            jitter: { type: "number", description: "old_film: 0..1 gate weave" },
            shadow_color: { type: "string", description: "duotone: hex color for shadows" },
            highlight_color: { type: "string", description: "duotone: hex color for highlights" },
            levels: { type: "number", description: "posterize: 2..16 color levels (default 4)" },
            size: { type: "number", description: "halftone: 0..1 dot size" },
            shake: { type: "number", description: "motion: 0..1 handheld camera shake" },
            shake_speed: { type: "number", description: "motion: 0..1" },
            pulse: { type: "number", description: "motion: 0..1 zoom punch on each beat" },
            pulse_rate: { type: "number", description: "motion: beats per second (default 2)" },
            ratio: { type: "number", description: "letterbox: target aspect ratio, e.g. 2.35 (default)" },
            block_size: { type: "number", description: "compression: 0..1 macroblock size (default 0.4); amount = 0..1 how bad the bitrate is (default 0.6)" },
            start_time: { type: "number", description: "Timing: when the effect starts, in seconds. For a clip: seconds from the clip's start (output time). For a track: timeline seconds. Requires end_time. Without timing the effect applies for the whole clip/track." },
            end_time: { type: "number", description: "Timing: when the effect ends, in seconds (same time base as start_time)" },
            fade_in: { type: "number", description: "Timing: seconds to ramp the effect in from start_time (default 0.5)" },
            fade_out: { type: "number", description: "Timing: seconds to ramp the effect out before end_time (default 0.5)" },
            easing: { type: "string", enum: ["linear", "easeIn", "easeOut", "easeInOut"], description: "Timing: ramp curve (default easeInOut)" },
            whole_clip: { type: "boolean", description: "Timing: true removes any timing window so the effect applies throughout" },
          },
          required: ["track_id", "effect"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "extract_audio",
        description: "Extract the audio track from a video clip into a new audio track.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "Video clip to extract audio from" },
            track_name: { type: "string", description: "Name for the new audio track" },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "generate_video",
        description: "Generate a video using ComfyUI. For T2V (text-to-video) just provide a prompt. For I2V (image-to-video), provide start_frame (image path) or source_clip_id (extracts last frame, respecting clip trim bounds - a split clip's last frame is at its trimEnd, not the source file's end). For IA2V (image+audio-to-video, e.g. talking head/lip-sync, music-video segments), you MUST provide BOTH an image (start_frame or source_clip_id) AND audio (source_audio or source_audio_clip_id). When you pass source_audio_clip_id for a TRIMMED clip (a segment created by split_clip), the tool extracts that segment's audio window - so each music-video segment animates to its OWN audio, not the start of the original file. audio_duration defaults to the segment's length when source_audio_clip_id resolves to a trimmed segment; otherwise it is REQUIRED in seconds (ComfyUI does NOT auto-derive video length from audio file size; the workflow's audio loader uses audio_duration to clip the audio and downstream nodes derive the frame count from it). MUSIC VIDEO RECIPE: split_clip the song into N segments → for each segment generate a distinct image with generate_image (different prompt per scene) → for each segment call generate_video with that segment's image as start_frame AND that segment's clip ID as source_audio_clip_id. Do NOT reuse the same source_audio_clip_id (or the original full-song clip ID) across multiple calls - every call would receive the same opening audio. If you generated an image with generate_image, pass its filePath as start_frame. If you generated audio with generate_tts/generate_audio, pass its filePath as source_audio. For R2V (reference-to-video, e.g. MiniMax H3), pass reference_images: an ordered array of image paths chosen from the project's assets - the model conditions on all of them at once and carries character identity, wardrobe, location and style across shots, which is what keeps a sequence consistent. Reference-to-video also produces its OWN audio, so do not build a separate track for it. R2V workflows with a video-reference slot can also EDIT an existing video (task:'edit' + source_video_clip_id: change something about a clip while its performance and composition survive) or CONTINUE one past its ending (task:'continue' + a slice_video_tail slice) - declare the intent with the task parameter and follow the matching prompt format from the r2v guide in your context.",
        parameters: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            negative_prompt: { type: "string" },
            width: { type: "number" },
            height: { type: "number" },
            frames: { type: "number", description: "Clip length in FRAMES (T2V/I2V only - for IA2V the frame count is derived from audio_duration). Use this only when the chosen workflow's INPUTS say its length field is in FRAMES; otherwise prefer duration_seconds." },
            duration_seconds: { type: "number", description: "Clip length in SECONDS. Workflows disagree on units - some take a frame count, some take seconds - so prefer this and the app converts to whatever the chosen workflow wants using its frame rate. Each mapped workflow's INPUTS list states its length field's unit explicitly; passing either unit works, but passing the stated one avoids a rounding step." },
            with_audio: { type: "boolean", description: "Ask for a clip that carries its OWN synchronized audio track, generated by the video model (routes to a t2va/i2va workflow). When true you MUST describe the sound in the `prompt` alongside the visuals - dialogue with the exact words spoken, sound effects, ambience, music - and you must NOT call generate_tts/generate_audio or add a separate audio track for this clip. Leave false/absent for silent video you will score separately, and do not use it together with source_audio (that is an ia2v lip-sync request, where the prompt describes visuals only)." },
            fps: { type: "number" },
            source_clip_id: { type: "string", description: "Clip ID to extract last frame from for I2V generation" },
            start_frame: { type: "string", description: "Direct path to starting frame image" },
            end_frame: { type: "string", description: "Path to the final image for FFLF (first-frame/last-frame) generation. Accepts a bare filename returned by generate_image, an /api/uploads/ URL, or an absolute path. Set this whenever the chosen workflow is type fflf or its INPUTS list an end-frame field - otherwise the workflow renders with whatever last frame was baked into it." },
            reference_images: {
              type: "array",
              items: { type: "string" },
              description: "R2V (reference-to-video, e.g. MiniMax H3): an ORDERED array of image paths the model conditions on. Routes the call to the r2v workflow. Pick these from the project's own assets - call list_assets / search_assets_semantic first and choose the images that actually depict this shot's character, prop, location or style, so the clip matches what is already on the timeline. Order is meaningful: the model addresses them from your prompt as <Picture 1>, <Picture 2>, … in the order you pass them, and you should say in the prompt what each one is for (\"keep her face from <Picture 1>\", \"match the lighting in <Picture 2>\"). Pass ONLY the references this shot needs - unused slots are stripped out of the workflow, so an irrelevant extra is the one thing that can contaminate the result. Accepts bare filenames from generate_image, /api/uploads/ URLs, or absolute paths.",
            },
            reference_audio: {
              type: "array",
              items: { type: "string" },
              description: "R2V only: optional audio reference(s) for the model to carry a voice or musical character from, addressed in the prompt as <Audio 1>. Set this ONLY when the user asked for a specific voice/sound to be matched - it cannot be used without at least one visual reference (reference_images or reference_videos), and it is NOT a lip-sync track (that is source_audio on an ia2v workflow). Leave it out and the model invents the audio from your prompt.",
            },
            reference_videos: {
              type: "array",
              items: { type: "string" },
              description: "R2V only: optional ordered video reference(s), addressed in the prompt as <Video 1>, <Video 2>, …. A video reference is a WHOLE-VIDEO relationship whose job must match the task parameter: the EDIT SOURCE (task:'edit' - the whole clip being modified; prefer source_video_clip_id for timeline clips), a CONTINUATION anchor (task:'continue' - a slice_video_tail tail slice, never a whole clip), or, with no task, a motion/camera reference the new shot echoes. Requires a workflow whose INPUTS declare a video-reference field. Accepts bare filenames, /api/uploads/ URLs, or absolute paths.",
            },
            task: {
              type: "string",
              enum: ["assemble", "edit", "continue"],
              description: "R2V intent. 'edit': modify an existing video - pass it via source_video_clip_id or as reference_videos[0], open the prompt's summary with [video editing], and put the keep-list in retention_analysis. 'continue': extend a clip from its ending - pass a slice_video_tail slice and open with [video continuation]. 'assemble': build a new clip from references ([reference generation]; the default when references are passed without a task). Declaring the task routes the call to the r2v workflow and validates that the matching video input was supplied.",
            },
            source_video_clip_id: {
              type: "string",
              description: "Timeline clip whose video becomes the r2v EDIT SOURCE (<Video 1>): the clip's trimmed segment is resolved to a file and prepended to reference_videos, and task defaults to 'edit'. Use for 'change X about this clip' requests. Do not also pass a slice_video_tail slice of the same clip.",
            },
            downscale_source: {
              type: "boolean",
              description: "Set ONLY after the tool refused because a reference/source video is much larger than the workflow's render resolution AND you have asked the user what to do. true = downscale the oversized video(s) to the workflow's resolution before sending (much faster, usually the right choice); false = send at native resolution anyway. Never set it preemptively - the user decides.",
            },
            source_audio: { type: "string", description: "Path to audio file for IA2V (image+audio to video) generation" },
            source_audio_clip_id: { type: "string", description: "Audio clip ID to use for IA2V generation" },
            audio_duration: { type: "number", description: "REQUIRED for IA2V: duration in seconds of the source audio to drive the video. ComfyUI will not auto-derive video length from the audio file, so you must pass this explicitly (use the audio's full duration, or a shorter value to trim)." },
            seed: { type: "number" },
            workflow_id: { type: "string", description: "Specific workflow ID to use (uses default for type if omitted)" },
            workflow_inputs: { type: "object", description: "Values for a mapped workflow's declared input fields, keyed by field key (e.g. {\"reference_audio\": \"/path/voice.wav\", \"duration\": 6}). The workflow list in your context names each workflow's REQUIRED and OPTIONAL fields and says when to set them. Only set OPTIONAL fields when the user's request actually calls for them; omitting one leaves the workflow's own value in place. Ignored by workflows that have no input map." },
          },
          required: ["prompt"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "generate_image",
        description: "Generate an image. Plugins: 'comfyui-image' (default, uses ComfyUI workflows for T2I/I2I) or 'nano-banana' (Google Nano Banana, fast, supports compositing multiple input images). For I2I/editing provide input_image path.",
        parameters: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            negative_prompt: { type: "string" },
            width: { type: "number" },
            height: { type: "number" },
            seed: { type: "number" },
            input_image: { type: "string", description: "Path to input image for img2img / editing" },
            workflow_id: { type: "string", description: "Specific ComfyUI workflow ID to use" },
            workflow_inputs: { type: "object", description: "Values for a mapped workflow's declared input fields, keyed by field key (e.g. {\"reference_audio\": \"/path/voice.wav\", \"duration\": 6}). The workflow list in your context names each workflow's REQUIRED and OPTIONAL fields and says when to set them. Only set OPTIONAL fields when the user's request actually calls for them; omitting one leaves the workflow's own value in place. Ignored by workflows that have no input map." },
            plugin: { type: "string", enum: ["comfyui-image", "nano-banana"], description: "Which image generation plugin to use" },
          },
          required: ["prompt"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "generate_tts",
        description: "Generate speech audio from text using a TTS (text-to-speech) workflow. The workflow uses voice cloning from a default voice file, or an uploaded voice file if provided. The generated audio should be added to an audio track.",
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "The text to convert to speech" },
            voice_file: { type: "string", description: "Path to a voice file for cloning (optional, uses workflow default if not provided)" },
            seed: { type: "number" },
            workflow_id: { type: "string", description: "Specific TTS workflow ID to use" },
            workflow_inputs: { type: "object", description: "Values for a mapped workflow's declared input fields, keyed by field key (e.g. {\"reference_audio\": \"/path/voice.wav\", \"duration\": 6}). The workflow list in your context names each workflow's REQUIRED and OPTIONAL fields and says when to set them. Only set OPTIONAL fields when the user's request actually calls for them; omitting one leaves the workflow's own value in place. Ignored by workflows that have no input map." },
          },
          required: ["text"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "generate_audio",
        description: "Generate music/audio using ComfyUI. Use 'tags' for style description and 'lyrics' for song lyrics. The prompt field is used as the style/tags if tags is not provided separately. The generated audio file should be added to an audio track.",
        parameters: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "General description or style tags for the audio" },
            tags: { type: "string", description: "Style/genre tags (e.g. 'Rock: A powerful, high-energy track with distorted guitars')" },
            lyrics: { type: "string", description: "Song lyrics with structure markers like [Verse 1], [Chorus], etc." },
            duration: { type: "number", description: "Duration in seconds" },
            seed: { type: "number" },
            workflow_id: { type: "string", description: "Specific workflow ID to use" },
            workflow_inputs: { type: "object", description: "Values for a mapped workflow's declared input fields, keyed by field key (e.g. {\"reference_audio\": \"/path/voice.wav\", \"duration\": 6}). The workflow list in your context names each workflow's REQUIRED and OPTIONAL fields and says when to set them. Only set OPTIONAL fields when the user's request actually calls for them; omitting one leaves the workflow's own value in place. Ignored by workflows that have no input map." },
          },
          required: ["prompt"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "run_fflf_workflow",
        description: "Generate a video by interpolating motion between a first frame and a last frame (FFLF). Both end frames are REQUIRED - provide start_frame + end_frame as paths (the bare filenames returned by generate_image work directly), OR provide source_clip_id (uses the clip's last frame as start_frame) together with end_frame. Routes to a workflow whose Type is set to fflf in Settings.",
        parameters: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "Describes the motion / transition between the two frames." },
            source_clip_id: { type: "string", description: "Existing clip whose last frame becomes the start_frame. Mutually exclusive with start_frame." },
            start_frame: { type: "string", description: "Path to the starting frame. Accepts a bare filename from generate_image (e.g. \"abc123.png\"), an /api/uploads/<name> URL, or an absolute path." },
            end_frame: { type: "string", description: "Path to the ending frame. Same path formats as start_frame. Required for FFLF workflows." },
            workflow_id: { type: "string", description: "Specific fflf workflow ID to use (uses the default fflf workflow if omitted)." },
            workflow_inputs: { type: "object", description: "Values for a mapped workflow's declared input fields, keyed by field key. See the workflow's INPUTS in your context." },
            frames: { type: "number" },
            fps: { type: "number" },
          },
          required: ["prompt", "end_frame"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "extract_last_frame",
        description: "Extract a frame from a video clip. Defaults to the last frame. Useful for preparing source images for I2V generation.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "Video clip to extract from" },
            time: { type: "number", description: "Time in seconds to extract (defaults to last frame)" },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "slice_video_tail",
        description: "Slice the LAST N frames of a video into a new short clip asset (audio stripped) for use as a CONTINUATION reference in reference-to-video (r2v) generation. THE CONTINUOUS-SHOT RECIPE: after generating shot A, call slice_video_tail on its asset (default 10 frames), then call generate_video for shot B with task:'continue' and reference_videos: [the returned filePath] alongside your usual reference_images - and write in the prompt (task tag [video continuation]) that the clip continues exactly from that video reference's last frame (same subjects mid-motion, same camera trajectory). The tool result names the tag to cite (<Video 1> when it is the first/only entry). Requires an r2v workflow whose INPUTS declare a video-reference field. If the workflow rejects a very short reference, re-slice with more frames (48 ≈ 2s at 24fps). Do NOT use this to prepare an EDIT source - [video editing] takes the whole clip (source_video_clip_id), not its tail.",
        parameters: {
          type: "object",
          properties: {
            asset_id: { type: "string", description: "Video asset to slice - pass the assetId returned by generate_video. Mutually exclusive with clip_id." },
            clip_id: { type: "string", description: "Timeline clip to slice instead of an asset. The tail is taken at the clip's trimEnd, so a split segment slices ITS OWN ending, not the source file's." },
            frames: { type: "number", description: "How many final frames to keep (default 10). Use more (e.g. 48 ≈ 2s at 24fps) if the r2v workflow rejects very short reference videos." },
          },
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "freeze_frame",
        description: "Insert a freeze frame (pause) at a specific point in a video clip. Splits the clip at that moment, extracts the frame as a still image, and inserts it as a paused video segment. Perfect for adding emphasis, voiceover annotations, or graphic overlays on a specific moment.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "Video clip to freeze" },
            time: { type: "number", description: "Time within the clip (seconds from clip start) to freeze at" },
            duration: { type: "number", description: "How long the freeze frame lasts in seconds (default: 3)" },
          },
          required: ["clip_id", "time"],
        },
      },
    },
    // --- Asset library tools ---
    {
      type: "function" as const,
      function: {
        name: "list_assets",
        description: "Browse previously generated assets (images, videos, audio, TTS) for this project. Assets are tracked automatically whenever AI generation tools are used, and persist across chat sessions.",
        parameters: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["video", "image", "tts", "audio"], description: "Filter by asset type" },
            limit: { type: "number", description: "Max results (default 20, max 100)" },
            offset: { type: "number", description: "Pagination offset" },
            favorite_only: { type: "boolean", description: "Only return favorited assets" },
          },
          required: [],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "search_assets",
        description: "Text search across asset prompts, tags, and workflow names.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Text to search for in prompts, tags, and names" },
            type: { type: "string", enum: ["video", "image", "tts", "audio"], description: "Filter by asset type" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "search_assets_semantic",
        description: "Semantic search across asset prompts using meaning-based matching (e.g. 'sunset landscape' finds 'golden hour over mountains').",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Natural language description to search for" },
            type: { type: "string", enum: ["video", "image", "tts", "audio"], description: "Filter by asset type" },
            top_k: { type: "number", description: "Max results (default 10)" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "get_asset_info",
        description: "Get full details about a generated asset including its original prompt, seed, workflow, and generation parameters. Use this to retrieve settings for regeneration.",
        parameters: {
          type: "object",
          properties: {
            asset_id: { type: "string", description: "The asset's ID. A filename, a stored file path, or an /api/uploads/… URL is also accepted and resolved to the matching asset. If it doesn't resolve, the error lists the project's actual asset IDs - pick from those rather than calling again with the same value." },
          },
          required: ["asset_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "tag_asset",
        description: "Set tags on a generated asset for organization and searchability.",
        parameters: {
          type: "object",
          properties: {
            asset_id: { type: "string", description: "Asset ID to tag" },
            tags: { type: "array", items: { type: "string" }, description: "Tags to set on the asset" },
          },
          required: ["asset_id", "tags"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "regenerate_asset",
        description: "Re-run the original generator (generate_video / generate_image / generate_tts / generate_audio / run_fflf_workflow) for an existing asset and overwrite its file in place. Timeline clips and image overlays that reference the asset's file path automatically pick up the new bytes - position, trim, effects, and overlay properties are preserved. Use this when the user asks to redo, tweak, iterate on, or rebuild the focused/selected item, or any asset returned by list_assets / get_asset_info. Omitted overrides fall back to the asset's stored prompt/seed/params, so calling with just asset_id rerolls with the same recipe.",
        parameters: {
          type: "object",
          properties: {
            asset_id: { type: "string", description: "Asset ID to regenerate. For a focused timeline clip or image overlay, look up the asset via the CURRENTLY SELECTED block's generation provenance." },
            prompt: { type: "string", description: "Override prompt (defaults to the asset's stored prompt)." },
            negative_prompt: { type: "string", description: "Override negative prompt." },
            seed: { type: "number", description: "Override seed. Omit for a fresh roll." },
            workflow_id: { type: "string", description: "Override workflow id (must match the asset's tool family)." },
            params: { type: "object", description: "Tool-specific parameter overrides merged on top of the asset's stored generationParams (e.g. {width: 1024, height: 768} for images, {frames: 81, fps: 24, audio_duration: 6} for video)." },
          },
          required: ["asset_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_clip_speed",
        description: "Change a clip's playback speed. Supports 0.25x (quarter speed) to 4x. Audio pitch is preserved by default. Optional speed ramps create smooth acceleration/deceleration curves (like iPhone slow-mo).",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            speed: { type: "number", description: "Playback speed (0.25 to 4.0, where 1.0 is normal)" },
            preserve_pitch: { type: "boolean", description: "Keep original audio pitch (default true). Set false to let pitch change with speed." },
            speed_ramp_in: { type: "number", description: "Duration in seconds to ramp from normal speed (1x) to the target speed. Creates a smooth ease-in curve. 0 = instant change (default)." },
            speed_ramp_out: { type: "number", description: "Duration in seconds to ramp from the target speed back to normal speed (1x). Creates a smooth ease-out curve. 0 = instant change (default)." },
          },
          required: ["clip_id", "speed"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "detect_silence",
        description: "Analyze a clip's ACTUAL audio waveform (via ffmpeg silencedetect) to find dead/silent sections. Use this instead of the transcript for cutting - transcript timestamps drift and cause cuts that clip into words. Returns clip-relative silent regions whose boundaries are already padded inward so they sit inside the silence, not on speech. To actually trim/speed these, prefer remove_silence.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            noise_db: { type: "number", description: "Threshold below which audio counts as silence, in dBFS (negative). Default -30. Lower (e.g. -40) = stricter/only quieter parts count as silence; higher (e.g. -25) = more aggressive." },
            min_silence: { type: "number", description: "Minimum length of a silent region to report, in seconds. Default 0.5." },
            padding: { type: "number", description: "Seconds of silence to preserve on each side of speech so words aren't clipped. Default 0.1." },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "remove_silence",
        description: "Detect dead/silent sections in a clip from its real audio waveform and either CUT them out (rippling the timeline closed) or SPEED them up - splitting at silence boundaries that are padded so speech is never clipped. This is the correct tool for 'trim/remove dead air', 'cut the silences', 'speed up the quiet parts', 'tighten this'. Cascades to locked linked audio. Requires the clip to be at 1x speed with no ramps. Cuts are computed from audio, not the transcript.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            action: { type: "string", enum: ["remove", "speed_up"], description: "'remove' = cut silent sections and close the gap (tightest; common for talking-head). 'speed_up' = keep them but play silent sections faster (preserves pacing/timing). Default 'remove'." },
            speed: { type: "number", description: "Playback speed for silent sections when action='speed_up' (1.25 to 8). Default 4." },
            preserve_pitch: { type: "boolean", description: "Keep audio pitch when speeding up silence (default true). Mostly irrelevant since these sections are silent." },
            noise_db: { type: "number", description: "Silence threshold in dBFS (negative). Default -30." },
            min_silence: { type: "number", description: "Minimum silent-region length to act on, in seconds. Default 0.5." },
            padding: { type: "number", description: "Seconds of silence kept on each side of speech so words aren't clipped. Default 0.1." },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "remove_track_silence",
        description: "Remove or speed up dead air across a WHOLE track at once, keeping reaction videos in sync. Unlike remove_silence (single clip, ripples one track), this skips sync-locked source-playing spans (never cuts your reaction while a source plays), tightens only the commentary, and ripples ALL tracks together so the paired Source clips stay lined up. This is the correct tool for 'cut the silence out of my reaction recording/track'. Point it at the '🎬 Reaction' track.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string", description: "The track to de-silence (e.g. the 🎬 Reaction track)." },
            action: { type: "string", enum: ["remove", "speed_up"], description: "'remove' cuts silent sections and closes the gap; 'speed_up' plays them faster. Default 'remove'." },
            speed: { type: "number", description: "Playback speed for silent sections when action='speed_up' (1.25 to 8). Default 4." },
            preserve_pitch: { type: "boolean", description: "Keep audio pitch when speeding up silence (default true)." },
            noise_db: { type: "number", description: "Silence threshold in dBFS (negative). Default -30." },
            min_silence: { type: "number", description: "Minimum silent-region length to act on, in seconds. Default 0.5." },
            padding: { type: "number", description: "Seconds of silence kept on each side of speech so words aren't clipped. Default 0.1." },
          },
          required: ["track_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_clip_fade",
        description: "Add fade in and/or fade out effects to a clip. Applies to both audio and video.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            fade_in: { type: "number", description: "Fade in duration in seconds (0 = no fade)" },
            fade_out: { type: "number", description: "Fade out duration in seconds (0 = no fade)" },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_clip_canvas_transform",
        description:
          "Position and size a video clip within the output frame (picture-in-picture, split-screen, quadrant layouts, etc.), and fix its orientation or playback direction. Coordinates are percentages of the output frame: x/y are the CENTER of the clip (0-100), width/height are its size as a percent of the output (100 = full frame). Clips on higher tracks render on top. Example quadrant layout (each clip 50%×50%): top-left x:25 y:25, top-right x:75 y:25, bottom-left x:25 y:75, bottom-right x:75 y:75. flip_h/flip_v/rotation fix sideways, upside-down, or mirrored imports; reverse plays the video backwards while its audio stays forward. Only affects the rendered export/preview; it does not move the clip on the timeline.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "The video clip ID" },
            x: { type: "number", description: "Horizontal center of the clip, as % of output width (0-100). Values outside 0-100 place it partly offscreen." },
            y: { type: "number", description: "Vertical center of the clip, as % of output height (0-100)." },
            width: { type: "number", description: "Clip width as % of output width (100 = full width)." },
            height: { type: "number", description: "Clip height as % of output height (100 = full height)." },
            flip_h: { type: "boolean", description: "Mirror the clip horizontally." },
            flip_v: { type: "boolean", description: "Flip the clip vertically." },
            rotation: { type: "number", enum: [0, 90, 180, 270], description: "Clockwise rotation in degrees." },
            reverse: { type: "boolean", description: "Play the video backwards; the clip's audio keeps playing forward." },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_clip_chroma_key",
        description: "Enable or configure chroma key (green screen) on a video clip. Removes the specified key color, making it transparent so lower video tracks show through. The clip's track should be above the background track in the timeline.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "The video clip ID" },
            enabled: { type: "boolean", description: "true to enable chroma key, false to disable" },
            color: { type: "string", description: "Key color as hex (default #00ff00 for green)" },
            similarity: { type: "number", description: "Color match tolerance 0.0-1.0 (default 0.3). Higher = more colors removed" },
            blend: { type: "number", description: "Edge softness 0.0-1.0 (default 0.05). Higher = softer edges" },
          },
          required: ["clip_id", "enabled"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_clip_effect",
        description: "Apply a GPU effect to one video clip, or tune/disable it. Effects: 'color_correction' (exposure/contrast/saturation/temperature/tint/vignette), 'look' (named grades), 'region' (blur or pixelate a rectangle, e.g. to hide an email or API key), 'glitch', 'old_film', 'duotone', 'posterize', 'halftone', 'motion' (camera shake / zoom pulse), 'letterbox' (cinematic bars), 'compression' (bad-bitrate blocking and artifacts), 'chromatic_aberration', 'vhs', 'crt', 'chroma_key'. A clip that enables an effect overrides the track-level setting for that effect; use set_track_effect to style a whole track. Effects show in the preview and are baked into the export. Add start_time/end_time (plus fade_in/fade_out) to apply the effect only for part of the clip, e.g. a 2s glitch at a cut, or a pixelated region only while a password is on screen.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "The video clip ID" },
            effect: { type: "string", enum: ["chromatic_aberration", "vhs", "crt", "chroma_key", "color_correction", "look", "region", "glitch", "old_film", "duotone", "posterize", "halftone", "motion", "letterbox", "compression"], description: "Which effect to change" },
            enabled: { type: "boolean", description: "Switch the effect on or off. Defaults to true when any parameter is given." },
            amount: { type: "number", description: "chromatic_aberration: 0..1 red/blue fringe strength (default 0.3)" },
            angle: { type: "number", description: "chromatic_aberration: fringe direction in degrees, 0 = horizontal" },
            grain: { type: "number", description: "vhs: 0..1 film grain (default 0.5)" },
            bleed: { type: "number", description: "vhs: 0..1 color bleed and tape wash (default 0.5)" },
            tracking: { type: "number", description: "vhs: 0..1 row jitter and drifting tracking static (default 0.3)" },
            intensity: { type: "number", description: "crt: 0..1 scan line, vignette and flicker strength (default 0.6)" },
            tint: { type: "number", description: "crt: 0..1 how far toward green phosphor (default 0.8)" },
            color: { type: "string", description: "chroma_key: key color as hex (default #00ff00)" },
            similarity: { type: "number", description: "chroma_key: 0..1 match tolerance (default 0.3)" },
            blend: { type: "number", description: "chroma_key: 0..1 edge softness (default 0.05)" },
            exposure: { type: "number", description: "color_correction: -1..1" },
            contrast: { type: "number", description: "color_correction: -1..1" },
            saturation: { type: "number", description: "color_correction: -1..1 (-1 = grayscale)" },
            temperature: { type: "number", description: "color_correction: -1 (cool) .. 1 (warm)" },
            color_tint: { type: "number", description: "color_correction: -1 (green) .. 1 (magenta)" },
            vignette: { type: "number", description: "color_correction: 0..1" },
            preset: { type: "string", enum: ["tealOrange", "vintage", "faded", "bwContrast", "cinematic"], description: "look: named grade" },
            strength: { type: "number", description: "look: 0..1 mix (default 1)" },
            mode: { type: "string", enum: ["blur", "pixelate"], description: "region: how to obscure the rectangle (default pixelate)" },
            x: { type: "number", description: "region: left edge as % of frame from the left (default 35)" },
            y: { type: "number", description: "region: top edge as % of frame from the top (default 35)" },
            width: { type: "number", description: "region: width as % of frame (default 30)" },
            height: { type: "number", description: "region: height as % of frame (default 30)" },
            blocks: { type: "number", description: "glitch: 0..1 block corruption (default 0.5); amount = 0..1 overall glitch strength" },
            sepia: { type: "number", description: "old_film: 0..1" },
            scratches: { type: "number", description: "old_film: 0..1 scratches and dust" },
            flicker: { type: "number", description: "old_film: 0..1" },
            jitter: { type: "number", description: "old_film: 0..1 gate weave" },
            shadow_color: { type: "string", description: "duotone: hex color for shadows" },
            highlight_color: { type: "string", description: "duotone: hex color for highlights" },
            levels: { type: "number", description: "posterize: 2..16 color levels (default 4)" },
            size: { type: "number", description: "halftone: 0..1 dot size" },
            shake: { type: "number", description: "motion: 0..1 handheld camera shake" },
            shake_speed: { type: "number", description: "motion: 0..1" },
            pulse: { type: "number", description: "motion: 0..1 zoom punch on each beat" },
            pulse_rate: { type: "number", description: "motion: beats per second (default 2)" },
            ratio: { type: "number", description: "letterbox: target aspect ratio, e.g. 2.35 (default)" },
            block_size: { type: "number", description: "compression: 0..1 macroblock size (default 0.4); amount = 0..1 how bad the bitrate is (default 0.6)" },
            start_time: { type: "number", description: "Timing: when the effect starts, in seconds. For a clip: seconds from the clip's start (output time). For a track: timeline seconds. Requires end_time. Without timing the effect applies for the whole clip/track." },
            end_time: { type: "number", description: "Timing: when the effect ends, in seconds (same time base as start_time)" },
            fade_in: { type: "number", description: "Timing: seconds to ramp the effect in from start_time (default 0.5)" },
            fade_out: { type: "number", description: "Timing: seconds to ramp the effect out before end_time (default 0.5)" },
            easing: { type: "string", enum: ["linear", "easeIn", "easeOut", "easeInOut"], description: "Timing: ramp curve (default easeInOut)" },
            whole_clip: { type: "boolean", description: "Timing: true removes any timing window so the effect applies throughout" },
          },
          required: ["clip_id", "effect"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_clip_lock",
        description: "Lock or unlock an extracted audio clip to its source video. When locked, splitting/moving/trimming/deleting the video automatically cascades to the audio, keeping them in sync. When unlocked, audio can be edited independently.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "The audio clip ID to lock/unlock" },
            locked: { type: "boolean", description: "true to lock (sync with video), false to unlock" },
          },
          required: ["clip_id", "locked"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "compose_and_export",
        description: "Render the timeline to an output video file. Resolution defaults to the project resolution but can be overridden (e.g. '1080x1080' for square, '1920x1080' for widescreen, '1080x1920' for portrait).",
        parameters: {
          type: "object",
          properties: {
            format: { type: "string", enum: ["mp4", "mov", "webm", "mkv"], description: "Output format (default: mp4)" },
            quality: { type: "string", enum: ["low", "medium", "high"], description: "Output quality - low (CRF 28), medium (CRF 23), high (CRF 18). Default: medium" },
            resolution: { type: "string", description: "Output resolution override, e.g. '1920x1080', '1080x1080', '720x1280'. Defaults to project resolution." },
          },
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "add_marker",
        description: "Add a named marker at a specific time on the project timeline.",
        parameters: {
          type: "object",
          properties: {
            time: { type: "number" },
            name: { type: "string" },
            color: { type: "string" },
          },
          required: ["time"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "list_markers",
        description: "List all markers in the project.",
        parameters: {
          type: "object",
          properties: {},
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delete_marker",
        description: "Delete a marker by its ID.",
        parameters: {
          type: "object",
          properties: {
            marker_id: { type: "string" },
          },
          required: ["marker_id"],
        },
      },
    },
    // --- Infographics (Remotion React components) ---
    {
      type: "function" as const,
      function: {
        name: "list_infographic_components",
        description: "Discover the available infographic/motion-graphic components with their id, category, description, example props, and prop schema. Call this FIRST when the user asks for anything visual beyond a plain caption (charts, callouts, lower thirds, etc.) so you know which component to pass to add_infographic.",
        parameters: {
          type: "object",
          properties: {
            category: {
              type: "string",
              enum: ["dataViz", "annotation", "branding", "list", "legacy"],
              description: "Filter to one category (optional).",
            },
          },
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "add_infographic",
        description: "Add a motion-graphic overlay rendered by a React/Remotion component. First call list_infographic_components to pick a component id and see its props schema. Props are validated against the component's Zod schema on the server - invalid fields come back as a structured error. Covers all overlay use cases: text, shapes, images, callouts, charts, lower thirds, etc.",
        parameters: {
          type: "object",
          properties: {
            component: { type: "string", description: "Component id from list_infographic_components, e.g. 'text.basic', 'shape.circle', 'callout.circle'." },
            props: { type: "object", description: "Component-specific props, shape from list_infographic_components." },
            start_time: { type: "number", description: "Timeline start in seconds." },
            end_time: { type: "number", description: "Timeline end in seconds. Defaults to start_time + component's defaultDuration." },
            x: { type: "number", description: "Center x as percent of frame width (0-100). Default 50." },
            y: { type: "number", description: "Center y as percent of frame height (0-100). Default 50." },
            width: { type: "number", description: "Width as percent of frame width (0-100). Defaults to the component's recommendedSize." },
            height: { type: "number", description: "Height as percent of frame height (0-100). Defaults to the component's recommendedSize." },
            rotation: { type: "number", description: "Rotation in degrees. Default 0." },
            opacity: { type: "number", description: "Base opacity 0-1. Default 1." },
            enter_animation: { type: "string", enum: ["none", "fadeIn", "slideLeft", "slideRight", "slideUp", "slideDown", "scaleIn"] },
            exit_animation: { type: "string", enum: ["none", "fadeOut", "slideLeft", "slideRight", "slideUp", "slideDown"] },
            enter_duration: { type: "number" },
            exit_duration: { type: "number" },
            name: { type: "string", description: "Label for the overlay in the timeline." },
            track_id: { type: "string", description: "Graphics track to place on (auto-created if omitted)." },
          },
          required: ["component", "props", "start_time"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "create_custom_infographic",
        description: "ESCAPE HATCH - only use when no built-in component from list_infographic_components fits the brief. Generates a bespoke Remotion React component from a natural-language description, validates/compiles/smoke-renders it, and places the resulting overlay on the timeline. Slow on first use (~10–30s while the LLM authors + Remotion bundles + Chromium renders a test frame). Returns overlay + component id. Failures come back with the specific validation or runtime errors so you can decide whether to retry with a clearer brief or fall back to a template.",
        parameters: {
          type: "object",
          properties: {
            brief: {
              type: "string",
              description: "Natural-language description of the motion graphic: content, style, key animations. The component cannot accept user-editable props - bake your content into the brief (exact text, numbers, colors).",
            },
            style_hints: {
              type: "string",
              description: "Optional extra guidance - color palette, typography, inspiration ('like an Apple keynote stat reveal').",
            },
            start_time: { type: "number", description: "Timeline start in seconds." },
            end_time: { type: "number", description: "Timeline end in seconds. Defaults to start_time + 4." },
            x: { type: "number", description: "Center x as percent of frame (0-100). Default 50." },
            y: { type: "number", description: "Center y as percent of frame (0-100). Default 50." },
            width: { type: "number", description: "Width as percent of frame. Default 100 (full frame)." },
            height: { type: "number", description: "Height as percent of frame. Default 100 (full frame)." },
            rotation: { type: "number" },
            opacity: { type: "number" },
            enter_animation: { type: "string", enum: ["none", "fadeIn", "slideLeft", "slideRight", "slideUp", "slideDown", "scaleIn"] },
            exit_animation: { type: "string", enum: ["none", "fadeOut", "slideLeft", "slideRight", "slideUp", "slideDown"] },
            name: { type: "string", description: "Label for the overlay in the timeline." },
            track_id: { type: "string" },
            max_attempts: { type: "number", description: "Retry budget when the generated component fails validation or smoke render. Default 3, max 5." },
            use_vision_review: { type: "boolean", description: "After a clean smoke render, show the frame to the vision LLM; allow ONE revision if the output doesn't match the brief. Costs an extra vision call on every generation; leave off unless the user specifically cares about fidelity." },
          },
          required: ["brief", "start_time"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "read_component_source",
        description:
          "Read the current TSX source of an existing custom infographic. Use this BEFORE patch_component_source so you know exactly what substring to target. Returns { source, brief, length, affectedOverlays }. The component_id is the value shown as 'component' on overlays from list_overlays (e.g. 'custom.a1b2c3'). Only works for components authored via create_custom_infographic - built-in templates and styleguide animations are not editable.",
        parameters: {
          type: "object",
          properties: {
            component_id: {
              type: "string",
              description: "The custom component id, e.g. 'custom.a1b2c3' (from list_overlays).",
            },
          },
          required: ["component_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "patch_component_source",
        description:
          "Edit the source of an existing custom infographic by finding a unique substring and replacing it. Use this for theming, color tweaks, layout fixes, animation timing changes - anything where you want to preserve the existing visual rather than recreate it. Fails if the search string is missing or appears more than once; in that case make it more specific. After a successful write the server validates, refreshes the registry, and runs a smoke render - the result includes `smoke: { ok, error?, frame? }`. IMPORTANT: edits are content-addressed, so changing source affects every overlay backed by this component_id (`affectedOverlays` in the result tells you the count in this project). To diverge a single occurrence, use create_custom_infographic instead.",
        parameters: {
          type: "object",
          properties: {
            component_id: {
              type: "string",
              description: "The custom component id, e.g. 'custom.a1b2c3' (from list_overlays).",
            },
            search: {
              type: "string",
              description: "Exact substring to find in the current source. Must match exactly once. Call read_component_source first to know what's there.",
            },
            replace: {
              type: "string",
              description: "Replacement text.",
            },
          },
          required: ["component_id", "search", "replace"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "rewrite_component_source",
        description:
          "Replace the entire TSX source of an existing custom infographic. Use for sweeping rewrites or restructures; for small targeted changes prefer patch_component_source. Server validates (TS parse, default export, allowed imports only - react, remotion, @remotion/*) - on failure the result includes `errors: string[]`. On success a smoke render runs and the result includes `smoke: { ok, error?, frame? }`. Edits are content-addressed and affect every overlay backed by this component_id.",
        parameters: {
          type: "object",
          properties: {
            component_id: {
              type: "string",
              description: "The custom component id, e.g. 'custom.a1b2c3' (from list_overlays).",
            },
            source: {
              type: "string",
              description: "Full TSX file contents. Must start with imports, end with `export default`. No code fences, no commentary.",
            },
          },
          required: ["component_id", "source"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "suggest_annotation_position",
        description: "VISION TOOL: Locate a described target inside a specific video frame using the vision LLM. Returns {x, y, width, height} as percentages of frame size, plus confidence. Cached per (clip, time, description). Use before add_infographic when the user asks you to annotate, circle, or point at something in a clip. For just describing the contents of a frame (no bounding box), use describe_frame_at.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            time_in_clip: { type: "number", description: "Time within the clip's SOURCE timebase (seconds). Usually clip.trimStart + offset-from-clip-start." },
            target_description: { type: "string", description: "Plain-language target, e.g. 'the red car', 'the laptop screen', 'the speaker's face'." },
          },
          required: ["clip_id", "time_in_clip", "target_description"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "add_captions_from_transcription",
        description: "Build a captions.kinetic infographic from the transcription of a track. Auto-extracts timed spans from the transcriptions table so you don't have to hand-author them. Requires transcribe_track to have run first.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string", description: "Track id (audio or video) whose transcription to read." },
            start_time: { type: "number", description: "Project-timeline start in seconds (default 0)." },
            end_time: { type: "number", description: "Project-timeline end in seconds (default: last transcribed segment)." },
            overlay_start_time: { type: "number", description: "Timeline time where the overlay begins. Defaults to start_time." },
            style: { type: "string", enum: ["tiktok", "karaoke", "subtitle"], description: "Caption animation style." },
            font_size: { type: "number" },
            color: { type: "string" },
            highlight_color: { type: "string" },
            background_color: { type: "string" },
            max_words_per_line: { type: "number" },
            align: { type: "string", enum: ["left", "center", "right"] },
            x: { type: "number" }, y: { type: "number" },
            width: { type: "number" }, height: { type: "number" },
          },
          required: ["track_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "add_audiogram",
        description: "Build an audiogram.bars overlay that reacts to an audio clip's waveform. Pre-samples the amplitude once server-side so the rendered component is instant. Use for podcasts, music reveals, or any audio-forward segment.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "Audio or audible-video clip id to visualize." },
            overlay_start_time: { type: "number", description: "Timeline start. Defaults to the clip's offset." },
            duration: { type: "number", description: "How long the audiogram shows. Defaults to the clip's trimmed length." },
            sample_count: { type: "number", description: "Amplitude samples in the array (more = smoother). Default ~30/sec." },
            style: { type: "string", enum: ["bars", "wave", "circular"] },
            bar_count: { type: "number" },
            bar_color: { type: "string" },
            background_color: { type: "string" },
            mirrored: { type: "boolean" },
            reactiveness: { type: "number", description: ">1 exaggerates, <1 dampens" },
            rounded_caps: { type: "boolean" },
            x: { type: "number" }, y: { type: "number" },
            width: { type: "number" }, height: { type: "number" },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "annotate_item",
        description: "One-shot 'circle the X at time T' helper. Calls suggest_annotation_position then add_infographic with a callout/highlight component positioned over the located item. Use for quick annotations; switch to the two-step flow when you want to inspect coordinates first.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
            time: { type: "number", description: "Time within the clip's SOURCE timebase (seconds)." },
            description: { type: "string", description: "Plain-language target to annotate." },
            annotation_type: { type: "string", description: "Component id to use (default 'callout.circle'; falls back to 'shape.circle' if callouts aren't registered yet)." },
            duration_seconds: { type: "number", description: "How long the annotation stays on screen. Default 3." },
            props: { type: "object", description: "Override props passed to the annotation component." },
          },
          required: ["clip_id", "time", "description"],
        },
      },
    },
    // --- Overlay CRUD (type-agnostic; creation lives in add_infographic) ---
    {
      type: "function" as const,
      function: {
        name: "update_overlay",
        description: "Update properties of an existing overlay.",
        parameters: {
          type: "object",
          properties: {
            overlay_id: { type: "string" },
            start_time: { type: "number" },
            end_time: { type: "number" },
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            opacity: { type: "number" },
            properties: { type: "object", description: "Type-specific properties to update (e.g. text, fontSize, color)" },
          },
          required: ["overlay_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delete_overlay",
        description: "Delete an overlay.",
        parameters: {
          type: "object",
          properties: {
            overlay_id: { type: "string" },
          },
          required: ["overlay_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "list_overlays",
        description: "List all overlays in the project with their properties and timing.",
        parameters: {
          type: "object",
          properties: {},
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_overlay_animation",
        description: "Set enter and exit animation presets for an overlay.",
        parameters: {
          type: "object",
          properties: {
            overlay_id: { type: "string" },
            enter_animation: { type: "string", enum: ["none", "fadeIn", "slideLeft", "slideRight", "slideUp", "slideDown", "scaleIn"] },
            exit_animation: { type: "string", enum: ["none", "fadeOut", "slideLeft", "slideRight", "slideUp", "slideDown"] },
            enter_duration: { type: "number", description: "Duration of enter animation in seconds" },
            exit_duration: { type: "number", description: "Duration of exit animation in seconds" },
          },
          required: ["overlay_id"],
        },
      },
    },
    // --- Transcription ---
    {
      type: "function" as const,
      function: {
        name: "transcribe_track",
        description: "Transcribe the audio content of a track using speech-to-text. Results are stored and can be searched.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            language: { type: "string", description: "Language code (e.g. 'en', 'es'). Auto-detected if omitted." },
          },
          required: ["track_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "search_transcription",
        description: "Search transcription text for words or patterns. Returns matching segments with time ranges.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Text or regex pattern to search for" },
            track_id: { type: "string", description: "Track ID to search (searches all tracks if omitted)" },
            regex: { type: "boolean", description: "If true, treat query as a regular expression" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "search_transcript_semantic",
        description: "Semantic search across transcription text using vector embeddings. Use for meaning-based queries like 'where do they discuss pricing?'.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Natural language search query" },
            track_id: { type: "string" },
            top_k: { type: "number", description: "Number of results (default: 10)" },
            time_start: { type: "number", description: "Only search after this time (seconds)" },
            time_end: { type: "number", description: "Only search before this time (seconds)" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "rename_speaker",
        description: "Rename a speaker label in transcription data.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string", description: "Track to update (updates all tracks if omitted)" },
            from: { type: "string", description: "Current speaker label" },
            to: { type: "string", description: "New speaker name" },
          },
          required: ["from", "to"],
        },
      },
    },
    // --- Transitions ---
    {
      type: "function" as const,
      function: {
        name: "add_transition",
        description: "Add a transition effect between two adjacent clips on the same track. Types: crossfade, fadeBlack, wipeLeft, wipeRight, wipeUp, wipeDown, slideLeft, slideRight, slideUp, slideDown, zoomIn, push.",
        parameters: {
          type: "object",
          properties: {
            clip_a_id: { type: "string", description: "The outgoing clip ID" },
            clip_b_id: { type: "string", description: "The incoming clip ID" },
            type: { type: "string", description: "Transition type (default: crossfade)" },
            duration: { type: "number", description: "Duration in seconds (default: 1.0)" },
          },
          required: ["clip_a_id", "clip_b_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "update_transition",
        description: "Update a transition's type or duration.",
        parameters: {
          type: "object",
          properties: {
            transition_id: { type: "string" },
            type: { type: "string" },
            duration: { type: "number" },
          },
          required: ["transition_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delete_transition",
        description: "Remove a transition between clips.",
        parameters: {
          type: "object",
          properties: {
            transition_id: { type: "string" },
          },
          required: ["transition_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "list_transitions",
        description: "List all transitions in the project.",
        parameters: {
          type: "object",
          properties: {},
        },
      },
    },
    // --- Zoom Cuts (per-clip zoom-in/hold/zoom-out windows for screen recordings) ---
    {
      type: "function" as const,
      function: {
        name: "add_zoom",
        description: [
          "Add a zoom-cut region to a video clip. Animates a zoom into (target_x, target_y) at the given scale, holds, then zooms back out. Times are in clip output seconds (post-speed-ramp), relative to the clip's start.",
          "",
          "BEST PRACTICES - follow these unless the user asks otherwise:",
          "• Hold the zoom through the WHOLE action, not just the trigger. A click usually has a UI response (modal, animation, state change) lasting 0.5-2s. Keep the zoom in until that response settles, plus ~1s of linger so viewers can register what changed. Total region length 2.5-5s is typical.",
          "• Pre-roll: start the region ~0.4-0.6s BEFORE the action so the camera is already there when it happens. This is what makes zooms feel intentional vs. reactive.",
          "• Asymmetric easing: use transition_in around 0.3s (snappy) and transition_out around 0.5s (gentler). Quick in feels intentional; slow out feels organic.",
          "• Don't bounce: if two events are within ~3s of each other, do NOT zoom out and back in. Either extend ONE region across both events, hold at a wider scale that covers both target regions, or skip the second.",
          "• Minimum 2s total region length - anything shorter feels jarring.",
          "• Cooldown: leave at least ~1s between regions for breathing room.",
          "• Scale by event type:",
          "    - Click / micro-interaction (single button, link, dropdown): 2.0-2.5",
          "    - Typing / form fill: 1.6-2.0",
          "    - Scrolling / panning content: 1.3-1.5",
          "    - Section reveal / 'look here' callout: 1.5-1.8",
          "",
          "If unsure where the action is, call suggest_zooms first - it returns regions already shaped according to these rules.",
        ].join("\n"),
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "The video clip ID" },
            start_time: { type: "number", description: "Start of zoom region (clip-output seconds, 0 = clip start). Should be ~0.4-0.6s BEFORE the action." },
            end_time: { type: "number", description: "End of zoom region. Should be AFTER the action's UI response settles, plus ~1s of linger. Aim for total length ≥ 2s." },
            transition_in: { type: "number", description: "Zoom-in animation duration in seconds. Default 0.3 (snappy)." },
            transition_out: { type: "number", description: "Zoom-out animation duration in seconds. Default 0.5 (gentler than zoom-in)." },
            target_x: { type: "number", description: "Center X of zoom as % of frame (0-100, default: 50)" },
            target_y: { type: "number", description: "Center Y of zoom as % of frame (0-100, default: 50)" },
            scale: { type: "number", description: "Zoom level (1.0 = no zoom). Click=2.0-2.5, typing=1.6-2.0, scroll=1.3-1.5, section reveal=1.5-1.8. Default 2.0." },
            easing: { type: "string", description: "linear | easeIn | easeOut | easeInOut (default: easeInOut, recommended)" },
          },
          required: ["clip_id", "start_time", "end_time"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "update_zoom",
        description: "Update an existing zoom-cut region.",
        parameters: {
          type: "object",
          properties: {
            zoom_id: { type: "string" },
            start_time: { type: "number" },
            end_time: { type: "number" },
            transition_in: { type: "number" },
            transition_out: { type: "number" },
            target_x: { type: "number" },
            target_y: { type: "number" },
            scale: { type: "number" },
            easing: { type: "string" },
            fill: { type: "number", description: "Tracked zooms only: keep the object at this % of the frame (scale becomes the max zoom). 0 switches back to a fixed scale." },
            smoothing: { type: "number", description: "Tracked zooms only: camera smoothing in seconds (default 0.1). Higher = steadier, slower to follow." },
          },
          required: ["zoom_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "track_object_zoom",
        description: [
          "Zoom in on a moving object and keep it in frame: tracks the object from one frame onward (video segmentation) and creates a zoom region whose target follows it. Use for 'follow the bird / ball / car / person' requests. For static screen-recording moments use add_hotspot or add_zoom instead.",
          "",
          "How to use: look at a frame of the clip at `time` to find the object, then pass its position as x/y (a point ON the object) or as a box around it. Coordinates are % of the frame as displayed (0,0 = top-left). Pick a frame where the object is clearly visible and reasonably large.",
          "Tracking runs until the object leaves the frame, the clip ends, or `end_time`. It can take a minute or more for long spans; the result reports how many seconds were tracked and whether the object was lost.",
          "Zoom level: `scale` holds a fixed zoom. Set `fill` to keep the object at a constant size instead (e.g. 40 = object spans 40% of the frame), with `scale` as the maximum zoom. Heavy zoom (above ~3x on 4K-to-1080p) looks soft, so keep `scale` modest.",
        ].join("\n"),
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "The video clip ID" },
            time: { type: "number", description: "Clip-output seconds of the frame the position refers to. Tracking starts here." },
            x: { type: "number", description: "Point on the object, 0-100 % of frame width." },
            y: { type: "number", description: "Point on the object, 0-100 % of frame height." },
            box_x: { type: "number", description: "Optional box around the object (more reliable than a point for thin or spread-out shapes): left edge %." },
            box_y: { type: "number", description: "Box top edge %." },
            box_width: { type: "number", description: "Box width %." },
            box_height: { type: "number", description: "Box height %." },
            scale: { type: "number", description: "Zoom level, or the maximum when fill is set. Default 2.5." },
            fill: { type: "number", description: "Keep the object at this % of the frame (auto zoom). Omit for a fixed scale." },
            end_time: { type: "number", description: "Stop tracking at this clip-output time. Default: until the object is lost or the clip ends." },
          },
          required: ["clip_id", "time"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "upscale_zoom",
        description: [
          "Sharpen a zoom cut with AI video upscaling (SeedVR2 on the user's ComfyUI server). A deep zoom has fewer real pixels than the output, so it looks soft; this renders the zoomed span, upscales it, and places the result as a clip on an 'Upscaled zooms' track directly above the original, covering it for the length of the zoom. The original clip and its zoom are not changed.",
          "Use when the user asks to upscale, sharpen or enhance a zoom. It takes a minute or more per 12 seconds of zoom (longer zooms are upscaled in equal parts and joined) and handles zooms up to 2 minutes. It refuses (with an explanation) when the zoom already has enough real pixels, so the failure text is worth relaying.",
          "Redo it after changing the zoom's timing, scale or target, since the upscaled clip is a baked copy. Pass remove:true to delete the upscaled clip again.",
        ].join("\n"),
        parameters: {
          type: "object",
          properties: {
            zoom_id: { type: "string", description: "The zoom region ID (from list_zooms)." },
            remove: { type: "boolean", description: "Remove this zoom's upscaled clip instead of creating one." },
          },
          required: ["zoom_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delete_zoom",
        description: "Remove a zoom-cut region from a clip.",
        parameters: {
          type: "object",
          properties: {
            zoom_id: { type: "string" },
          },
          required: ["zoom_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "list_zooms",
        description: "List all zoom-cut regions on a clip.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
          },
          required: ["clip_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "suggest_zooms",
        description: [
          "Auto-detect zoom-cut moments in a screen recording using pairwise frame diffing. Detects three event types and returns regions already shaped to professional conventions:",
          "• Click / micro-interaction: scale 2.3x",
          "• Typing / sustained input: scale 1.8x",
          "• Scrolling / panning content: scale 1.4x",
          "",
          "Each suggested region includes 0.5s pre-roll, 1.5s hold-after (so the zoom stays in for the UI response, not just the trigger), 0.3s zoom-in / 0.5s zoom-out, and is merged with neighbors that fall within ~2.5s to avoid back-to-back stutter. Sub-2s regions are dropped.",
          "",
          "Returns suggested ZoomRegion objects WITHOUT inserting them - call add_zoom for each you want to keep. Each suggestion has a `reason` field describing the detected event.",
        ].join("\n"),
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
          },
          required: ["clip_id"],
        },
      },
    },
    // --- Hotspots (user-placed time+location annotations that drive zoom regions) ---
    {
      type: "function" as const,
      function: {
        name: "add_hotspot",
        description: [
          "Add a hotspot to a video clip - a single point at (time, target_x, target_y) tagged with a kind. Hotspots are the SOURCE OF TRUTH for derived zoom regions: adding a hotspot automatically generates a polished zoom region (pre-roll, hold-after, asymmetric easing, merge-with-neighbors all applied per best practice). The user can drop hotspots manually in the editor; you can also place them via this tool when the user describes where the action is.",
          "",
          "Pick `kind` based on what's happening:",
          "  - `click`  → button press, link, dropdown - tight 2.3x zoom, ~2s region",
          "  - `typing` → input fields, code editing, sustained input - 1.8x zoom, longer hold (~2.5s)",
          "  - `scroll` → page/list scrolling - light 1.4x zoom, preserves orientation",
          "  - `look`   → 'look here' callout for ambient emphasis - 1.5x soft zoom",
          "",
          "If you want non-default scale/holdAfter etc, supply them; otherwise the kind's defaults are used. After insert, derived zoom regions are regenerated automatically - you do NOT need to also call add_zoom.",
        ].join("\n"),
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "The video clip ID" },
            time: { type: "number", description: "When the action happens (clip-output seconds, 0 = clip start)" },
            target_x: { type: "number", description: "Where the action is, X as % of frame (0-100, 50 = center)" },
            target_y: { type: "number", description: "Where the action is, Y as % of frame (0-100, 50 = center)" },
            kind: { type: "string", description: "click | typing | scroll | look (default: click)" },
            scale: { type: "number", description: "Override the kind's default zoom level. Click=2.0-2.5, typing=1.6-2.0, scroll=1.3-1.5, look=1.4-1.7." },
            pre_roll: { type: "number", description: "Seconds before `time` to start the zoom-in. Default by kind (0.3-0.5s)." },
            hold_after: { type: "number", description: "Seconds after `time` to keep zoomed. Default by kind (1.5-2.0s); raise for actions with long UI responses." },
            transition_in: { type: "number", description: "Zoom-in animation duration. Default 0.3 (snappy)." },
            transition_out: { type: "number", description: "Zoom-out animation duration. Default 0.55 (gentler)." },
            easing: { type: "string", description: "linear | easeIn | easeOut | easeInOut (default easeInOut)" },
            label: { type: "string", description: "Optional human-readable note" },
          },
          required: ["clip_id", "time", "target_x", "target_y"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "update_hotspot",
        description: "Update a hotspot's params (kind, scale, holdAfter, etc.). The derived zoom region is automatically regenerated. Switching `kind` resets unspecified params to that kind's defaults - clean for 'change this click to a typing zoom'.",
        parameters: {
          type: "object",
          properties: {
            hotspot_id: { type: "string" },
            time: { type: "number" },
            target_x: { type: "number" },
            target_y: { type: "number" },
            kind: { type: "string", description: "click | typing | scroll | look" },
            scale: { type: "number" },
            pre_roll: { type: "number" },
            hold_after: { type: "number" },
            transition_in: { type: "number" },
            transition_out: { type: "number" },
            easing: { type: "string" },
            enabled: { type: "number", description: "1 = active, 0 = soft-disabled (no zoom emitted)" },
            label: { type: "string" },
          },
          required: ["hotspot_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delete_hotspot",
        description: "Remove a hotspot. The derived zoom region is automatically deleted (manual zoom regions on the clip survive).",
        parameters: {
          type: "object",
          properties: {
            hotspot_id: { type: "string" },
          },
          required: ["hotspot_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "list_hotspots",
        description: "List all hotspots on a clip with their kind, time, target, and zoom params.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string" },
          },
          required: ["clip_id"],
        },
      },
    },
    // --- Scene Analysis ---
    {
      type: "function" as const,
      function: {
        name: "analyze_scenes",
        description: "VISION TOOL: Detect scene changes across every clip on a video track, capture a key frame at each boundary, and describe each frame using the vision LLM. Use this when you need to understand the visual contents of a track end-to-end - e.g. 'what's in this video?', 'summarize the footage', 'find all scenes with X'. Bulk operation: can be slow on long tracks. For a single moment, prefer describe_frame_at; for a not-yet-placed asset, prefer describe_asset_frame.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string", description: "Track to analyze" },
            threshold: { type: "number", description: "Scene detection sensitivity (0.1=very sensitive, 0.8=only major changes, default: 0.3)" },
          },
          required: ["track_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "get_scene_descriptions",
        description: "Get scene descriptions for a track. Returns timestamps with visual descriptions and tags.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            time_start: { type: "number", description: "Only return scenes after this time" },
            time_end: { type: "number", description: "Only return scenes before this time" },
          },
          required: ["track_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "search_scenes",
        description: "Search scene descriptions by text. Find scenes matching a visual query like 'outdoor', 'person speaking', 'title card'.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Text to search for in scene descriptions and tags" },
            track_id: { type: "string", description: "Search specific track (searches all if omitted)" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "describe_frame_at",
        description: "VISION TOOL: Capture a single video frame at a project-timeline timestamp on a track and describe it using the vision LLM. Use this when you need to see what's happening at one specific moment of footage already on the timeline (e.g. 'what's on screen at 0:05?', 'describe the frame the user is paused on'). The track must have a video clip whose timeline span covers `time`; clip offsets, trims, and speed are handled internally. For a whole-track summary, use analyze_scenes; for an asset not on the timeline, use describe_asset_frame.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            time: {
              type: "number",
              description: "Project-timeline time in seconds (the same time space shown on the editor's playhead). Must fall within a video clip's range on this track.",
            },
          },
          required: ["track_id", "time"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "describe_asset_frame",
        description: "VISION TOOL: Describe a frame from a video or image asset in the project's asset library, without placing it on the timeline. Use this when the user asks about something in the asset browser, a generated image/video, or any asset they haven't dragged to the timeline yet (e.g. 'what's in that generated clip?', 'does this image have a person?'). For images, the file is described directly. For videos, defaults to the midpoint frame - pass `time` to pick a different moment.",
        parameters: {
          type: "object",
          properties: {
            asset_id: { type: "string", description: "Asset ID (from list_assets / search_assets / get_asset_info). A stored uploads filename also works, e.g. the file name returned by an export." },
            time: {
              type: "number",
              description: "For video assets: seconds from the start of the source file. Omit to default to the midpoint of the asset.",
            },
          },
          required: ["asset_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "describe_last_frame",
        description: "VISION TOOL: Describe the LAST visible frame of a video clip (timeline-aware: respects trimEnd and split clips) or a video asset. Use this instead of guessing a near-end timestamp with describe_frame_at / describe_asset_frame - those frequently fail near the end because reported duration can overshoot the decodable range. Especially useful before run_fflf_workflow when you need to know what the start frame should connect *from*.",
        parameters: {
          type: "object",
          properties: {
            clip_id: { type: "string", description: "Clip to inspect. Uses (duration - trimEnd) as the source time, so split clips report their visible end, not the file's end." },
            asset_id: { type: "string", description: "Asset to inspect (mutually exclusive with clip_id). Uses the recorded duration." },
          },
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "view_image",
        description: "VISION TOOL: Load the ACTUAL pixels of an image or video frame into your own vision so you can inspect it directly (you see the real image, not a separate model's text description). Use this whenever the user asks you to look at, check, review, or critique a specific image/asset/frame, or before editing one so you can see what needs changing. Provide exactly one of asset_id, clip_id, or file_path. For videos, omit `time` to view the midpoint frame, or pass a timestamp. After viewing, if changes are needed, act with the appropriate tools (e.g. regenerate_asset, generate_image with input_image for img2img edits, or overlay/infographic tools). Prefer this over describe_asset_frame when you yourself are image-capable and want to make a judgement about the visual content.",
        parameters: {
          type: "object",
          properties: {
            asset_id: { type: "string", description: "Asset to view (image or video) from list_assets / search_assets / get_asset_info." },
            clip_id: { type: "string", description: "Timeline video clip to view a frame from (mutually exclusive with asset_id)." },
            file_path: { type: "string", description: "A bare uploads filename (e.g. a freshly generated image like \"abc123.png\") or absolute path. Use for files not yet registered as assets." },
            time: { type: "number", description: "For videos: the frame to grab. With clip_id this is PROJECT-timeline seconds; with asset_id it is seconds into the source file. Omit to use the midpoint." },
          },
        },
      },
    },
    // --- Web research & image sourcing ---
    {
      type: "function" as const,
      function: {
        name: "web_search",
        description: "Search the web for information. Returns titles, URLs, and snippets. Use this to find stock images, reference photos, B-roll sources, article content, or facts to display as overlays.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query" },
            num_results: { type: "number", description: "Number of results (default 8, max 20)" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "fetch_webpage",
        description: "Fetch and extract the main readable content of a web page. Use after web_search to read a promising result, or to pull details from a user-provided URL.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "URL to fetch" },
            max_length: { type: "number", description: "Max character length of returned content (default 15000)" },
          },
          required: ["url"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "download_image",
        description: "Download an image from a URL (or local path) and register it as a project asset. Use when you find an image online that should go on the timeline or as an overlay. Returns assetId + local URL; the image then appears in the asset library and can be dropped onto tracks or used as an image overlay.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "Image URL or local path" },
            description: { type: "string", description: "Short description of the image - stored as the asset's prompt and used for semantic search. Should capture what the image shows." },
            source_page_url: { type: "string", description: "Optional: the page the image was found on (for provenance)" },
          },
          required: ["url"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "fetch_video_subtitles",
        description:
          "Read a video's subtitles/captions from a URL (YouTube, X/Twitter, Vimeo, news embeds, etc.) WITHOUT downloading the video. Returns a timestamped transcript so you can locate exactly when a quote is said, then pass that span to download_video. Cheap first step - always try this before downloading. If the video has no captions, it says so and you fall back to download_video (full) + transcribe_media_file.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "The video page URL." },
            langs: { type: "string", description: "Optional yt-dlp subtitle language filter (default 'en.*,en')." },
          },
          required: ["url"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "download_video",
        description:
          "Download a video (or just a time span of it) from a URL into the asset library. Prefer downloading only the span you need: pass start_time/end_time (seconds, from the subtitle transcript) to fetch just that moment. Registers a video asset and returns its assetId + filePath; place it with add_clip(file_path=...). Works on any yt-dlp-supported site.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "The video page URL." },
            start_time: { type: "number", description: "Span start in seconds. Omit to download the whole video." },
            end_time: { type: "number", description: "Span end in seconds. Omit to download the whole video." },
            description: { type: "string", description: "What the clip shows / the quote said - stored as the asset's description for search and review." },
            source_page_url: { type: "string", description: "Optional provenance URL (if different from url)." },
          },
          required: ["url"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "transcribe_media_file",
        description:
          "Transcribe a downloaded media file that is NOT on a track yet (e.g. the filePath returned by download_video). Use this for the fallback lane when a source has no subtitles: download the full video, transcribe it here, find the quote's timestamps, then trim to the span. Returns a timestamped transcript.",
        parameters: {
          type: "object",
          properties: {
            file_path: { type: "string", description: "Path relative to uploads/ (the filePath from download_video)." },
            language: { type: "string", description: "Optional language hint (e.g. 'en')." },
          },
          required: ["file_path"],
        },
      },
    },
    // Planning
    {
      type: "function" as const,
      function: {
        name: "update_plan",
        description: "Create or manage an execution plan for complex multi-step tasks. Use 'create' to propose a plan (starts in draft status for user review). Use 'update_step' to mark steps in_progress/completed/failed during execution. Use 'set_status' to change plan status when user approves or to mark plan completed.",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["create", "update_step", "set_status", "add_steps", "revise"], description: "Action to perform" },
            title: { type: "string", description: "Plan title (for create/revise)" },
            steps: { type: "array", items: { type: "object", properties: { label: { type: "string" } }, required: ["label"] }, description: "Steps (for create/add_steps/revise)" },
            step_id: { type: "string", description: "Step ID to update (for update_step)" },
            step_status: { type: "string", enum: ["pending", "in_progress", "completed", "skipped", "failed"], description: "New step status (for update_step)" },
            step_notes: { type: "string", description: "Optional note for the step (for update_step)" },
            plan_status: { type: "string", enum: ["draft", "approved", "executing", "completed", "cancelled"], description: "New plan status (for set_status)" },
          },
          required: ["action"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "list_projects",
        description: "List all projects in the workspace with their id, name, and current folderId (null = at the root). Use this to find a project's id before moving it into a folder.",
        parameters: {
          type: "object",
          properties: {},
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "list_folders",
        description: "List all folders in the workspace with their id, name, and parentId (null = top-level).",
        parameters: {
          type: "object",
          properties: {},
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "create_folder",
        description: "Create a new folder for organizing projects. Optionally nest it inside an existing folder via parent_id.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Folder name" },
            parent_id: { type: "string", description: "Optional parent folder id to nest this folder inside" },
          },
          required: ["name"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "rename_folder",
        description: "Rename an existing folder.",
        parameters: {
          type: "object",
          properties: {
            folder_id: { type: "string" },
            name: { type: "string", description: "New folder name" },
          },
          required: ["folder_id", "name"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delete_folder",
        description: "Delete a folder. Any projects and sub-folders it contains are moved to the root (they are NOT deleted).",
        parameters: {
          type: "object",
          properties: {
            folder_id: { type: "string" },
          },
          required: ["folder_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "move_project_to_folder",
        description: "Move a project into a folder. Omit project_id to move the current project. Pass folder_id null (or omit it) to move the project back to the root.",
        parameters: {
          type: "object",
          properties: {
            project_id: { type: "string", description: "Project to move (defaults to the current project)" },
            folder_id: { type: "string", description: "Destination folder id; omit or null to move to the root" },
          },
        },
      },
    },
    ...WORKFLOW_SKILL_TOOL_DEFINITIONS,
    ...COMFY_DIRECT_TOOL_DEFINITIONS,
  ];
}

export async function streamChat(
  messages: ChatMessage[],
  tools?: ReturnType<typeof getToolDefinitions>,
  configOverride?: Partial<LLMConfig>
): Promise<Response> {
  const config = { ...(await getLLMConfig()), ...configOverride };

  if (detectProvider(config.apiBaseUrl, config.provider) === "anthropic") {
    return anthropicStream({
      apiBaseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
      model: config.model,
      temperature: config.temperature,
      maxOutputTokens: config.maxOutputTokens,
      messages: messages as unknown as OAIMessage[],
      tools: tools as unknown as OAITool[] | undefined,
    });
  }

  // api.openai.com goes through the Responses API: the newer reasoning models
  // refuse function tools on /chat/completions. Other OpenAI-compatible
  // servers (Ollama, OpenRouter, vLLM, LMStudio) only speak chat completions.
  if (isOpenAIEndpoint(config.apiBaseUrl)) {
    return openaiResponsesStream({
      apiBaseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
      model: config.model,
      temperature: config.temperature,
      maxOutputTokens: config.maxOutputTokens,
      messages: messages as unknown as OAIMessage[],
      tools: tools as unknown as OAITool[] | undefined,
    });
  }

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    temperature: config.temperature,
    max_tokens: config.maxOutputTokens,
    stream: true,
  };

  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  const hasVision = messages.some((m) => Array.isArray(m.content) && m.content.some((p) => "image_url" in p));
  if (hasVision) {
    console.log(`[llm] Vision request to ${config.apiBaseUrl} model=${config.model}, payload size=${JSON.stringify(body).length} bytes`);
  }

  const payload = JSON.stringify(body);
  const url = new URL(buildChatCompletionsUrl(config.apiBaseUrl));
  const isHttps = url.protocol === "https:";
  const requestFn = isHttps ? httpsRequest : httpRequest;

  // Use a fresh agent per request to avoid stale pooled connections,
  // and set generous timeouts for long-running LLM inference
  const agent = isHttps
    ? new HttpsAgent({ keepAlive: false })
    : new HttpAgent({ keepAlive: false });

  return new Promise<Response>((resolve, reject) => {
    const req = requestFn(
      url,
      {
        method: "POST",
        agent,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.socket?.setTimeout(0);
        res.socket?.setKeepAlive(true, 5000);

        if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
          let errorBody = "";
          res.on("data", (chunk: Buffer) => (errorBody += chunk));
          res.on("end", () =>
            reject(new Error(`LLM API error ${res.statusCode}: ${errorBody}`))
          );
          return;
        }

        const webStream = Readable.toWeb(res as unknown as Readable);
        resolve(
          new Response(webStream as ReadableStream, {
            status: res.statusCode || 200,
          })
        );
      }
    );

    // 5 minute timeout - LLM inference with vision can take a long time
    req.setTimeout(300_000, () => {
      req.destroy(new Error("LLM request timed out (5 min)"));
    });

    req.on("error", reject);
    req.on("socket", (socket) => {
      socket.setTimeout(0);
      socket.setKeepAlive(true, 5000);
    });

    req.write(payload);
    req.end();
  });
}

export async function chatCompletion(
  messages: ChatMessage[],
  tools?: ReturnType<typeof getToolDefinitions> | Array<Record<string, unknown>>,
  overrides?: {
    model?: string;
    apiBaseUrl?: string;
    apiKey?: string;
    provider?: string;
    /**
     * Skip the model's internal chain-of-thought when the caller has a
     * tight retry loop of its own. Used by custom-infographic authoring
     * because Kimi-k2.6 with thinking enabled burns its entire output
     * budget on reasoning tokens before emitting any code. Translates to
     * provider-specific fields; other providers ignore the extras.
     */
    disableThinking?: boolean;
    /**
     * Per-call override of `max_tokens`. Defaults to the user's config
     * value (typically 16384). Authoring sets a tighter cap so a runaway
     * thinking-model can't chew up the entire budget before surfacing.
     */
    maxOutputTokens?: number;
    /**
     * OpenAI-compatible `tool_choice`. Use an object like
     * `{ type: "function", function: { name: "submit_x" } }` to force
     * the model into a specific function call - shuts down preamble and
     * (on most providers) the reasoning_content block too.
     */
    toolChoice?: "auto" | "required" | "none" | { type: "function"; function: { name: string } };
    /**
     * Override the mid-stream idle timeout. Default 90s. Bump this for
     * workloads where the model legitimately pauses between chunks for
     * long stretches - e.g. local LMStudio serving a thinking-heavy
     * model can go quiet for minutes between phases of generation.
     */
    idleTimeoutMs?: number;
  },
) {
  const config = await getLLMConfig();
  const model = overrides?.model || config.model;
  const apiBaseUrl = overrides?.apiBaseUrl || config.apiBaseUrl;
  const apiKey = overrides?.apiKey || config.apiKey;
  const provider = detectProvider(apiBaseUrl, overrides?.provider || config.provider);

  if (provider === "anthropic") {
    return anthropicChat({
      apiBaseUrl,
      apiKey,
      model,
      temperature: config.temperature,
      maxOutputTokens: config.maxOutputTokens,
      messages: messages as unknown as OAIMessage[],
      tools: tools as unknown as OAITool[] | undefined,
      // Anthropic has thinking off by default and we never opt in here,
      // so there's nothing to disable - left as a no-op.
    });
  }

  const useResponsesApi = isOpenAIEndpoint(apiBaseUrl);
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: config.temperature,
    max_tokens: overrides?.maxOutputTokens ?? config.maxOutputTokens,
    // Streaming is an internal implementation detail here - we assemble the
    // full response and return the same OAIChatResponse-shaped object that
    // the old non-streaming path did. The reason to stream: a non-streaming
    // request blocks on the full generation before any bytes come back, and
    // Kimi-style providers with thinking enabled commonly take 5+ minutes
    // to emit a multi-thousand-token component. We don't know in advance
    // whether the provider has stalled or is just working, so a single
    // wall-clock ceiling is a bad bet. Instead we stream, accumulate, and
    // enforce a per-token idle timeout below.
    stream: true,
  };

  if (tools && tools.length > 0) {
    body.tools = tools;
  }

  if (overrides?.toolChoice !== undefined) {
    body.tool_choice = overrides.toolChoice;
  }

  if (overrides?.disableThinking) {
    // Per-provider flags to minimize server-side chain-of-thought. The
    // providers use overlapping-but-not-identical enums for `reasoning_effort`,
    // so we pick the lowest value that's safe across all of them:
    //   Moonshot/Kimi: `minimal|low|medium|high` - accepts "low".
    //   vLLM (Qwen, etc.): `none|low|medium|high` - 400s on "minimal"
    //   ("Input should be 'none', 'low', 'medium' or 'high'").
    //   "low" is the lowest value the Moonshot/vLLM branch can both accept;
    //   for Moonshot the reduction below "minimal" doesn't matter in
    //   practice since `enable_thinking=false` is the hard off switch.
    // We intentionally skip `thinking: false` - Moonshot/Anthropic both
    // require `thinking` to be an object when present (Moonshot 400s with
    // "bool is not acceptable").
    // api.openai.com never sees this body: the Responses adapter below maps
    // disableThinking to `reasoning.effort: "none"` itself.
    body.enable_thinking = false;
    body.reasoning_effort = "low";
  }

  // Idle timeout: abort if no bytes arrive within this window. An active
  // generation resets this on every chunk, so arbitrarily long outputs are
  // fine as long as the provider is still producing. A truly stalled
  // connection gets killed quickly. Callers with legitimately bursty output
  // (local thinking models that pause minutes between phases) can bump it
  // via overrides.idleTimeoutMs.
  const IDLE_MS = overrides?.idleTimeoutMs ?? 90_000;
  const HEARTBEAT_MS = 10_000;
  const abort = new AbortController();
  let idleTimedOut = false;
  const scheduleIdle = () => setTimeout(() => {
    idleTimedOut = true;
    abort.abort();
  }, IDLE_MS);
  let idleTimer = scheduleIdle();
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = scheduleIdle();
  };

  const tag = `[llm/stream ${model}]`;
  const t0 = Date.now();
  const payloadBytes = JSON.stringify(body).length;
  const messageCount = Array.isArray(messages) ? messages.length : 0;
  console.log(
    `${tag} → ${apiBaseUrl} messages=${messageCount} payload=${payloadBytes}b tools=${tools?.length ?? 0}`,
  );

  let res: Response;
  try {
    res = useResponsesApi
      ? await openaiResponsesStream({
          apiBaseUrl,
          apiKey,
          model,
          temperature: config.temperature,
          maxOutputTokens: overrides?.maxOutputTokens ?? config.maxOutputTokens,
          messages: messages as unknown as OAIMessage[],
          tools: tools as unknown as OAITool[] | undefined,
          toolChoice: overrides?.toolChoice,
          disableThinking: overrides?.disableThinking,
          signal: abort.signal,
        })
      : await fetch(buildChatCompletionsUrl(apiBaseUrl), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: abort.signal,
        });
  } catch (err) {
    clearTimeout(idleTimer);
    // fetch reports every network failure as a bare "fetch failed"; the real
    // reason (EHOSTDOWN, ECONNREFUSED, ...) lives on err.cause. Surface it with
    // the endpoint so a stale API URL is obvious from the tool result alone.
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    const reason = cause?.code || cause?.message;
    const msg = idleTimedOut
      ? `chatCompletion idle ${IDLE_MS}ms without headers`
      : `${(err as Error).message}${reason ? ` (${reason})` : ""} - could not reach ${apiBaseUrl}`;
    console.error(`${tag} ✗ connect failed after ${Date.now() - t0}ms: ${msg}`);
    throw new Error(msg);
  }

  const headersMs = Date.now() - t0;
  console.log(`${tag} headers status=${res.status} at ${headersMs}ms`);

  if (!res.ok) {
    clearTimeout(idleTimer);
    const errorText = await res.text();
    throw new Error(`LLM API error ${res.status}: ${errorText}`);
  }
  if (!res.body) {
    clearTimeout(idleTimer);
    throw new Error("LLM API: no response body");
  }

  // Heartbeat: log progress every HEARTBEAT_MS so a human watching the log
  // can tell the difference between "still generating" and "dead". Shows
  // chunk count, elapsed, and an estimate of content so far.
  const progress = { chunks: 0, bytes: 0, firstByteMs: -1 };
  const heartbeat = setInterval(() => {
    const elapsed = Date.now() - t0;
    console.log(
      `${tag} ⏱ ${elapsed}ms chunks=${progress.chunks} bytes=${progress.bytes}` +
      (progress.firstByteMs >= 0 ? ` ttfb=${progress.firstByteMs}ms` : " (no bytes yet)"),
    );
  }, HEARTBEAT_MS);

  try {
    const result = await assembleStreamedCompletion(res.body, (ev) => {
      resetIdle();
      progress.chunks++;
      progress.bytes += ev.bytes;
      if (progress.firstByteMs < 0) progress.firstByteMs = Date.now() - t0;
    });
    const totalMs = Date.now() - t0;
    const content = result.choices[0]?.message?.content ?? "";
    const reasoning = result.choices[0]?.message?.reasoning_content ?? "";
    const toolCalls = result.choices[0]?.message?.tool_calls?.length ?? 0;
    console.log(
      `${tag} ✓ ${totalMs}ms chunks=${progress.chunks} content=${content.length}ch reasoning=${reasoning.length}ch toolCalls=${toolCalls} finish=${result.choices[0]?.finish_reason}`,
    );
    return result;
  } catch (err) {
    const totalMs = Date.now() - t0;
    const msg = idleTimedOut
      ? `chatCompletion idle ${IDLE_MS}ms mid-stream (chunks=${progress.chunks}, bytes=${progress.bytes}, ttfb=${progress.firstByteMs}ms)`
      : (err as Error).message;
    console.error(`${tag} ✗ ${totalMs}ms ${msg}`);
    throw new Error(msg);
  } finally {
    clearTimeout(idleTimer);
    clearInterval(heartbeat);
  }
}

/**
 * Read an OpenAI-compatible `stream: true` chat.completions SSE and fold
 * the deltas into a single response object with the same shape callers
 * expect from a non-streamed completion: `choices[0].message.{content,
 * reasoning_content, tool_calls}` plus `choices[0].finish_reason`.
 *
 * `onTick` is called every time a chunk is consumed - used by the caller
 * to reset its idle-timeout watchdog.
 */
async function assembleStreamedCompletion(
  body: ReadableStream<Uint8Array>,
  onTick: (ev: { bytes: number }) => void,
): Promise<{
  choices: Array<{
    message: {
      role: "assistant";
      content: string;
      reasoning_content?: string;
      tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
    };
    finish_reason: string;
  }>;
}> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let finishReason = "";
  const toolCalls: Array<{ id: string; type: string; function: { name: string; arguments: string } }> = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    onTick({ bytes: value?.byteLength ?? 0 });
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        const choice = parsed.choices?.[0];
        const delta = choice?.delta;
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (delta?.content) content += delta.content;
        if (delta?.reasoning_content) reasoning += delta.reasoning_content;
        if (delta?.thinking) reasoning += delta.thinking;
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            while (toolCalls.length <= idx) {
              toolCalls.push({ id: "", type: "function", function: { name: "", arguments: "" } });
            }
            if (tc.id) toolCalls[idx].id = tc.id;
            if (tc.function?.name) toolCalls[idx].function.name += tc.function.name;
            if (tc.function?.arguments) toolCalls[idx].function.arguments += tc.function.arguments;
          }
        }
      } catch {
        // Malformed chunk - ignore and keep reading. Providers occasionally
        // emit partial JSON mid-chunk that the next chunk completes.
      }
    }
  }

  return {
    choices: [
      {
        message: {
          role: "assistant",
          content,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason || "stop",
      },
    ],
  };
}
