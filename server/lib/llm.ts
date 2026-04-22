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

type MessageContent =
  | string
  | Array<
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string } }
    >;

interface ChatMessage {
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
  /** "auto" | "anthropic" | "openai" — auto routes by base URL. */
  provider: string;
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
 * too lets you point authoring at a totally different provider — useful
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

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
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
        description: "Apply a track-level visual treatment to every video clip on a track so infographics placed on higher tracks read more clearly. Presets: 'mute' (desaturate + dim), 'mono' (grayscale), 'dim' (darken), 'blur' (defocus), 'tint' (color wash — uses `color`), 'none' (clear). Intensity 0..1 controls strength.",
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
        description: "Generate a video using ComfyUI. For T2V (text-to-video) just provide a prompt. For I2V (image-to-video), provide start_frame (image path) or source_clip_id (extracts last frame). For IA2V (image+audio-to-video, e.g. talking head/lip-sync), you MUST provide BOTH an image (start_frame or source_clip_id) AND audio (source_audio or source_audio_clip_id), AND you MUST pass `audio_duration` (in seconds) — ComfyUI does NOT auto-derive the video length from the audio file; the workflow's audio loader uses audio_duration to clip the audio and downstream nodes derive the frame count from it. Omitting audio_duration in IA2V returns an error. Use the duration of the audio asset (or shorter to trim). If you generated an image with generate_image, pass its filePath as start_frame. If you generated audio with generate_tts/generate_audio, pass its filePath as source_audio.",
        parameters: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            negative_prompt: { type: "string" },
            width: { type: "number" },
            height: { type: "number" },
            frames: { type: "number", description: "Number of frames to generate (T2V/I2V only — for IA2V the frame count is derived from audio_duration)." },
            fps: { type: "number" },
            source_clip_id: { type: "string", description: "Clip ID to extract last frame from for I2V generation" },
            start_frame: { type: "string", description: "Direct path to starting frame image" },
            source_audio: { type: "string", description: "Path to audio file for IA2V (image+audio to video) generation" },
            source_audio_clip_id: { type: "string", description: "Audio clip ID to use for IA2V generation" },
            audio_duration: { type: "number", description: "REQUIRED for IA2V: duration in seconds of the source audio to drive the video. ComfyUI will not auto-derive video length from the audio file, so you must pass this explicitly (use the audio's full duration, or a shorter value to trim)." },
            seed: { type: "number" },
            workflow_id: { type: "string", description: "Specific workflow ID to use (uses default for type if omitted)" },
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
          },
          required: ["prompt"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "run_fflf_workflow",
        description: "Continue a video from an existing clip by extracting its last frame and generating new video (I2V). Alternatively provide a start_frame path directly.",
        parameters: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            source_clip_id: { type: "string", description: "Clip to continue from (extracts last frame)" },
            start_frame: { type: "string", description: "Direct path to starting frame image" },
            end_frame: { type: "string", description: "Path to ending frame image (optional)" },
            frames: { type: "number" },
            fps: { type: "number" },
          },
          required: ["prompt"],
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
            asset_id: { type: "string", description: "Asset ID to look up" },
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
            quality: { type: "string", enum: ["low", "medium", "high"], description: "Output quality — low (CRF 28), medium (CRF 23), high (CRF 18). Default: medium" },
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
        description: "Add a motion-graphic overlay rendered by a React/Remotion component. First call list_infographic_components to pick a component id and see its props schema. Props are validated against the component's Zod schema on the server — invalid fields come back as a structured error. Covers all overlay use cases: text, shapes, images, callouts, charts, lower thirds, etc.",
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
        description: "ESCAPE HATCH — only use when no built-in component from list_infographic_components fits the brief. Generates a bespoke Remotion React component from a natural-language description, validates/compiles/smoke-renders it, and places the resulting overlay on the timeline. Slow on first use (~10–30s while the LLM authors + Remotion bundles + Chromium renders a test frame). Returns overlay + component id. Failures come back with the specific validation or runtime errors so you can decide whether to retry with a clearer brief or fall back to a template.",
        parameters: {
          type: "object",
          properties: {
            brief: {
              type: "string",
              description: "Natural-language description of the motion graphic: content, style, key animations. The component cannot accept user-editable props — bake your content into the brief (exact text, numbers, colors).",
            },
            style_hints: {
              type: "string",
              description: "Optional extra guidance — color palette, typography, inspiration ('like an Apple keynote stat reveal').",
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
        name: "suggest_annotation_position",
        description: "Use a vision model to locate a described target in a specific video frame. Returns {x, y, width, height} as percentages of frame size, plus confidence. Cached per (clip, time, description). Use before add_infographic when the user asks you to annotate, circle, or point at something in a clip.",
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
    // --- Scene Analysis ---
    {
      type: "function" as const,
      function: {
        name: "analyze_scenes",
        description: "Detect scene changes in a video track, capture key frames, and describe each scene using AI vision. This gives you visual understanding of what's happening in the video.",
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
        description: "Capture and describe a single video frame at a specific timestamp. Use when you need to see what's happening at a particular moment.",
        parameters: {
          type: "object",
          properties: {
            track_id: { type: "string" },
            time: { type: "number", description: "Timestamp in seconds to capture" },
          },
          required: ["track_id", "time"],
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
            description: { type: "string", description: "Short description of the image — stored as the asset's prompt and used for semantic search. Should capture what the image shows." },
            source_page_url: { type: "string", description: "Optional: the page the image was found on (for provenance)" },
          },
          required: ["url"],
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
  ];
}

export async function streamChat(
  messages: ChatMessage[],
  tools?: ReturnType<typeof getToolDefinitions>
): Promise<Response> {
  const config = await getLLMConfig();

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
  const url = new URL(`${config.apiBaseUrl}/chat/completions`);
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

    // 5 minute timeout — LLM inference with vision can take a long time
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
     * the model into a specific function call — shuts down preamble and
     * (on most providers) the reasoning_content block too.
     */
    toolChoice?: "auto" | "required" | "none" | { type: "function"; function: { name: string } };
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
      // so there's nothing to disable — left as a no-op.
    });
  }

  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: config.temperature,
    max_tokens: overrides?.maxOutputTokens ?? config.maxOutputTokens,
    // Streaming is an internal implementation detail here — we assemble the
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
    // Per-provider flags to minimize server-side chain-of-thought. Each
    // provider rejects the shapes it doesn't use, so we only send the
    // keys that are accepted by at least one of the providers we actually
    // hit.
    //   Moonshot/Kimi: `enable_thinking=false` — their real off switch.
    //   OpenAI/Moonshot: `reasoning_effort="minimal"` — Moonshot's enum is
    //   `minimal|low|medium|high` (no "none"), OpenAI's is the same. This
    //   is the lowest-effort acceptable everywhere; a full "off" has to
    //   come from `enable_thinking` on Moonshot.
    // We intentionally skip `thinking: false` — Moonshot/Anthropic both
    // require `thinking` to be an object when present (Moonshot 400s with
    // "bool is not acceptable").
    body.enable_thinking = false;
    body.reasoning_effort = "minimal";
  }

  // Idle timeout: abort if no bytes arrive for 90s. An active generation
  // resets this on every chunk, so arbitrarily long outputs are fine as
  // long as the provider is still producing. A truly stalled connection
  // gets killed quickly.
  const IDLE_MS = 90_000;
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
    res = await fetch(`${apiBaseUrl}/chat/completions`, {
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
    const msg = idleTimedOut
      ? `chatCompletion idle ${IDLE_MS}ms without headers`
      : (err as Error).message;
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
 * `onTick` is called every time a chunk is consumed — used by the caller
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
        // Malformed chunk — ignore and keep reading. Providers occasionally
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
