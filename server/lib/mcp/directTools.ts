import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { executeToolCall } from "../toolExecutor";
import { publishAppEvent } from "../appEvents";
import { cloneProject } from "../cloneProject";

// Shared "direct tools" surface for MCP servers (stdio and HTTP). Each
// connected client gets its own session holding the active project.
export interface McpToolSession {
  activeProjectId: string | null;
}

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

const exposedTools = [
  "get_project_status",
  "get_clip_info",
  "get_timeline_overview",
  "add_clip",
  "split_clip",
  "trim_clip",
  "move_clip",
  "close_track_gaps",
  "delete_clip",
  "duplicate_clip",
  "add_track",
  "delete_track",
  "rename_track",
  "reorder_tracks",
  "set_track_volume",
  "set_track_enabled",
  "set_track_mute",
  "set_track_visibility",
  "extract_audio",
  "generate_video",
  "generate_image",
  "generate_tts",
  "generate_audio",
  "run_fflf_workflow",
  "compose_and_export",
  "add_marker",
  "list_markers",
  "delete_marker",
  "add_text_overlay",
  "add_shape_overlay",
  "add_image_overlay",
  "update_overlay",
  "delete_overlay",
  "list_overlays",
  "set_overlay_animation",
  "transcribe_track",
  "search_transcription",
  "search_transcript_semantic",
  "rename_speaker",
  "add_transition",
  "update_transition",
  "delete_transition",
  "list_transitions",
  "analyze_scenes",
  "get_scene_descriptions",
  "search_scenes",
  "describe_frame_at",
  "describe_asset_frame",
  "describe_last_frame",
  "extract_last_frame",
  "freeze_frame",
  "set_clip_lock",
  "set_clip_speed",
  "set_clip_fade",
  "set_clip_canvas_transform",
  "set_clip_chroma_key",
  "set_clip_effect",
  "detect_silence",
  "remove_silence",
];

const projectIdProp = {
  project_id: {
    type: "string" as const,
    description: "Project ID (uses active project if omitted)",
  },
};

export const DIRECT_TOOL_SCHEMAS: Record<string, { description: string; inputSchema: Record<string, unknown> }> = {
  list_projects: {
    description: "List all projects.",
    inputSchema: { type: "object", properties: {} },
  },
  create_project: {
    description: "Create a new empty project.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Project name" },
        description: { type: "string", description: "Optional description" },
      },
      required: ["name"],
    },
  },
  clone_project: {
    description:
      "Deep-clone a project (tracks, clips, overlays, markers, assets, transcripts, media files) into a new project and make it the active project. Omit project_id to clone the active project. Returns { id, name, source_project_id, counts }.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Project to clone (defaults to the active project)" },
        name: { type: "string", description: "Name for the clone (defaults to \"<source name> (Copy)\")" },
      },
    },
  },
  set_active_project: {
    description: "Set the active project for subsequent tool calls.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Project ID to set as active" },
      },
      required: ["project_id"],
    },
  },
  get_project_status: {
    description: "Get the current project status: all tracks, clips, and positions.",
    inputSchema: { type: "object", properties: { ...projectIdProp } },
  },
  get_clip_info: {
    description: "Get detailed info about a specific clip.",
    inputSchema: {
      type: "object",
      properties: { clip_id: { type: "string" }, ...projectIdProp },
      required: ["clip_id"],
    },
  },
  get_timeline_overview: {
    description: "Get a bird's-eye view of the entire timeline.",
    inputSchema: { type: "object", properties: { ...projectIdProp } },
  },
  add_clip: {
    description: "Import a file as a new clip on a track.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        track_id: { type: "string" },
        track_name: { type: "string" },
        track_type: { type: "string", enum: ["video", "audio"] },
        offset: { type: "number" },
        ...projectIdProp,
      },
      required: ["file_path"],
    },
  },
  split_clip: {
    description: "Split a clip at a specific time point.",
    inputSchema: {
      type: "object",
      properties: { clip_id: { type: "string" }, time: { type: "number" }, ...projectIdProp },
      required: ["clip_id", "time"],
    },
  },
  trim_clip: {
    description: "Set in/out points of a clip.",
    inputSchema: {
      type: "object",
      properties: { clip_id: { type: "string" }, trim_start: { type: "number" }, trim_end: { type: "number" }, ...projectIdProp },
      required: ["clip_id"],
    },
  },
  move_clip: {
    description: "Move a clip to a new timeline position.",
    inputSchema: {
      type: "object",
      properties: { clip_id: { type: "string" }, offset: { type: "number" }, track_id: { type: "string" }, ...projectIdProp },
      required: ["clip_id", "offset"],
    },
  },
  close_track_gaps: {
    description: "Pack all clips on a track end to end in start-time order, removing gaps and overlaps left by trimming.",
    inputSchema: {
      type: "object",
      properties: { track_id: { type: "string" }, start_time: { type: "number" }, ...projectIdProp },
      required: ["track_id"],
    },
  },
  delete_clip: {
    description: "Remove a clip from the timeline.",
    inputSchema: {
      type: "object",
      properties: { clip_id: { type: "string" }, ...projectIdProp },
      required: ["clip_id"],
    },
  },
  set_clip_effect: {
    description:
      "Apply a GPU effect to a video clip or tune/disable it: color_correction (exposure/contrast/saturation/temperature/color_tint -1..1, vignette 0..1), look (preset tealOrange|vintage|faded|bwContrast|cinematic, strength), region (mode blur|pixelate, x/y/width/height in % of frame, amount), glitch (amount, blocks), old_film (sepia, scratches, flicker, jitter), duotone (shadow_color, highlight_color hex), posterize (levels 2..16), halftone (size), motion (shake, shake_speed, pulse, pulse_rate), letterbox (ratio), compression (amount, block_size), chromatic_aberration (amount, angle), vhs (grain, bleed, tracking), crt (intensity, tint), chroma_key (color, similarity, blend). enabled defaults to true when a parameter is given. start_time/end_time (clip-output seconds) with fade_in/fade_out/easing limit the effect to a window; whole_clip=true clears it.",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string" },
        effect: { type: "string", enum: ["chromatic_aberration", "vhs", "crt", "chroma_key", "color_correction", "look", "region", "glitch", "old_film", "duotone", "posterize", "halftone", "motion", "letterbox", "compression"] },
        enabled: { type: "boolean" },
        amount: { type: "number" }, angle: { type: "number" },
        grain: { type: "number" }, bleed: { type: "number" }, tracking: { type: "number" },
        intensity: { type: "number" }, tint: { type: "number" },
        color: { type: "string" }, similarity: { type: "number" }, blend: { type: "number" },
        exposure: { type: "number" }, contrast: { type: "number" }, saturation: { type: "number" },
        temperature: { type: "number" }, color_tint: { type: "number" }, vignette: { type: "number" },
        preset: { type: "string" }, strength: { type: "number" },
        mode: { type: "string" }, x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" },
        blocks: { type: "number" }, sepia: { type: "number" }, scratches: { type: "number" }, flicker: { type: "number" }, jitter: { type: "number" },
        shadow_color: { type: "string" }, highlight_color: { type: "string" }, levels: { type: "number" }, size: { type: "number" },
        shake: { type: "number" }, shake_speed: { type: "number" }, pulse: { type: "number" }, pulse_rate: { type: "number" }, ratio: { type: "number" },
        block_size: { type: "number" },
        start_time: { type: "number" }, end_time: { type: "number" }, fade_in: { type: "number" }, fade_out: { type: "number" },
        easing: { type: "string" }, whole_clip: { type: "boolean" },
        ...projectIdProp,
      },
      required: ["clip_id", "effect"],
    },
  },
  set_clip_canvas_transform: {
    description:
      "Position/size a video clip within the output frame (picture-in-picture, split-screen, quadrants), fix its orientation, or reverse it. x/y are the clip CENTER as % of output (0-100); width/height are size as % of output. Higher tracks render on top. flip_h/flip_v/rotation fix mirrored or rotated imports; reverse plays video backwards with audio staying forward. Only affects the rendered frame, not the timeline position.",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string" },
        x: { type: "number", description: "Center x, % of output width (0-100)" },
        y: { type: "number", description: "Center y, % of output height (0-100)" },
        width: { type: "number", description: "Width, % of output (100 = full)" },
        height: { type: "number", description: "Height, % of output (100 = full)" },
        flip_h: { type: "boolean", description: "Mirror horizontally" },
        flip_v: { type: "boolean", description: "Flip vertically" },
        rotation: { type: "number", enum: [0, 90, 180, 270], description: "Clockwise degrees" },
        reverse: { type: "boolean", description: "Play video backwards; audio stays forward" },
        ...projectIdProp,
      },
      required: ["clip_id"],
    },
  },
  duplicate_clip: {
    description: "Create a copy of a clip.",
    inputSchema: {
      type: "object",
      properties: { clip_id: { type: "string" }, offset: { type: "number" }, ...projectIdProp },
      required: ["clip_id"],
    },
  },
  add_track: {
    description: "Create a new empty track.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, type: { type: "string", enum: ["video", "audio"] }, ...projectIdProp },
      required: ["name", "type"],
    },
  },
  delete_track: {
    description: "Delete a track and all its clips.",
    inputSchema: {
      type: "object",
      properties: { track_id: { type: "string" }, ...projectIdProp },
      required: ["track_id"],
    },
  },
  rename_track: {
    description: "Rename a track.",
    inputSchema: {
      type: "object",
      properties: { track_id: { type: "string" }, name: { type: "string" }, ...projectIdProp },
      required: ["track_id", "name"],
    },
  },
  reorder_tracks: {
    description: "Reorder tracks.",
    inputSchema: {
      type: "object",
      properties: { track_ids: { type: "array", items: { type: "string" } }, ...projectIdProp },
      required: ["track_ids"],
    },
  },
  set_track_volume: {
    description: "Set track volume.",
    inputSchema: {
      type: "object",
      properties: { track_id: { type: "string" }, volume: { type: "number" }, ...projectIdProp },
      required: ["track_id", "volume"],
    },
  },
  set_track_enabled: {
    description: "Enable or disable a track (mute + hide in one call).",
    inputSchema: {
      type: "object",
      properties: { track_id: { type: "string" }, enabled: { type: "boolean" }, ...projectIdProp },
      required: ["track_id", "enabled"],
    },
  },
  set_track_mute: {
    description: "Mute or unmute a track's audio only.",
    inputSchema: {
      type: "object",
      properties: { track_id: { type: "string" }, muted: { type: "boolean" }, ...projectIdProp },
      required: ["track_id", "muted"],
    },
  },
  set_track_visibility: {
    description: "Show or hide a video track.",
    inputSchema: {
      type: "object",
      properties: { track_id: { type: "string" }, visible: { type: "boolean" }, ...projectIdProp },
      required: ["track_id", "visible"],
    },
  },
  extract_audio: {
    description: "Extract audio from a video clip into a new audio track.",
    inputSchema: {
      type: "object",
      properties: { clip_id: { type: "string" }, track_name: { type: "string" }, ...projectIdProp },
      required: ["clip_id"],
    },
  },
  generate_video: {
    description: "Generate a video using the configured generation plugin. Supports T2V, I2V, and IA2V (image+audio to video). For IA2V you MUST also pass `audio_duration` (seconds) - ComfyUI does not auto-derive video length from the audio file; the workflow uses audio_duration to clip the audio and derive frame count.",
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string" }, width: { type: "number" }, height: { type: "number" }, frames: { type: "number" }, source_clip_id: { type: "string" }, start_frame: { type: "string" }, source_audio: { type: "string" }, source_audio_clip_id: { type: "string" }, audio_duration: { type: "number", description: "Required for IA2V - duration in seconds of the source audio to drive the video." }, ...projectIdProp },
      required: ["prompt"],
    },
  },
  generate_image: {
    description: "Generate an image using the configured generation plugin.",
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string" }, width: { type: "number" }, height: { type: "number" }, ...projectIdProp },
      required: ["prompt"],
    },
  },
  generate_tts: {
    description: "Generate speech from text using a TTS workflow with voice cloning.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" }, voice_file: { type: "string" }, ...projectIdProp },
      required: ["text"],
    },
  },
  generate_audio: {
    description: "Generate audio using the configured generation plugin.",
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string" }, duration: { type: "number" }, ...projectIdProp },
      required: ["prompt"],
    },
  },
  run_fflf_workflow: {
    description: "Generate a video by interpolating motion between a first frame and a last frame (FFLF). Both frames are required - start_frame + end_frame as paths (bare filenames from generate_image work directly), or source_clip_id (uses the clip's last frame) with end_frame.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        source_clip_id: { type: "string" },
        start_frame: { type: "string" },
        end_frame: { type: "string" },
        frames: { type: "number" },
        fps: { type: "number" },
        ...projectIdProp,
      },
      required: ["prompt", "end_frame"],
    },
  },
  compose_and_export: {
    description: "Render timeline to output video file with optional resolution and quality overrides.",
    inputSchema: {
      type: "object",
      properties: { format: { type: "string" }, quality: { type: "string" }, resolution: { type: "string" }, ...projectIdProp },
    },
  },
  add_marker: {
    description: "Add a timeline marker.",
    inputSchema: {
      type: "object",
      properties: { time: { type: "number" }, name: { type: "string" }, color: { type: "string" }, ...projectIdProp },
      required: ["time"],
    },
  },
  list_markers: {
    description: "List all markers.",
    inputSchema: { type: "object", properties: { ...projectIdProp } },
  },
  delete_marker: {
    description: "Delete a marker.",
    inputSchema: {
      type: "object",
      properties: { marker_id: { type: "string" }, ...projectIdProp },
      required: ["marker_id"],
    },
  },
  list_folders: {
    description: "List all folders in the workspace (id, name, parentId).",
    inputSchema: { type: "object", properties: {} },
  },
  create_folder: {
    description: "Create a new folder for organizing projects. Optionally nest it via parent_id.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        parent_id: { type: "string", description: "Optional parent folder id" },
      },
      required: ["name"],
    },
  },
  rename_folder: {
    description: "Rename an existing folder.",
    inputSchema: {
      type: "object",
      properties: { folder_id: { type: "string" }, name: { type: "string" } },
      required: ["folder_id", "name"],
    },
  },
  delete_folder: {
    description: "Delete a folder; contained projects and sub-folders are moved to the root (not deleted).",
    inputSchema: {
      type: "object",
      properties: { folder_id: { type: "string" } },
      required: ["folder_id"],
    },
  },
  move_project_to_folder: {
    description: "Move a project into a folder. Omit project_id to move the active project; omit folder_id (or null) to move to the root.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Project to move (defaults to active project)" },
        folder_id: { type: "string", description: "Destination folder id; omit/null for root" },
      },
    },
  },
};

// Workspace-organization tools are global - they operate across projects and
// must NOT be gated by the "active project" requirement below.
const globalFolderTools = new Set([
  "list_folders",
  "create_folder",
  "rename_folder",
  "delete_folder",
  "move_project_to_folder",
]);

export async function callDirectTool(
  name: string,
  args: Record<string, unknown>,
  session: McpToolSession
): Promise<McpToolResult> {
  if (name === "list_projects") {
    const projects = await db.select().from(schema.projects);
    return { content: [{ type: "text", text: JSON.stringify(projects, null, 2) }] };
  }

  if (name === "create_project") {
    const projectName = typeof args.name === "string" ? args.name.trim() : "";
    if (!projectName) {
      return { content: [{ type: "text", text: "name is required" }], isError: true };
    }
    const id = newId();
    const now = new Date().toISOString();
    await db.insert(schema.projects).values({
      id,
      name: projectName,
      description: typeof args.description === "string" ? args.description : "",
      frameRate: 30,
      resolution: "1920x1080",
      createdAt: now,
      updatedAt: now,
    });
    session.activeProjectId = id;
    publishAppEvent({ type: "project_created", projectId: id });
    return { content: [{ type: "text", text: JSON.stringify({ id, name: projectName }, null, 2) }] };
  }

  if (name === "clone_project") {
    const sourceId = (typeof args.project_id === "string" && args.project_id) || session.activeProjectId;
    if (!sourceId) {
      return {
        content: [{ type: "text", text: "No project selected. Pass project_id or use set_active_project." }],
        isError: true,
      };
    }
    const newName = typeof args.name === "string" && args.name.trim() ? args.name.trim() : undefined;
    let cloned: { newProjectId: string; counts: Record<string, number> };
    try {
      cloned = await cloneProject(sourceId, newName);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Clone failed";
      return { content: [{ type: "text", text: `Clone failed: ${message}` }], isError: true };
    }
    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, cloned.newProjectId));
    session.activeProjectId = cloned.newProjectId;
    publishAppEvent({ type: "project_created", projectId: cloned.newProjectId });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          id: cloned.newProjectId,
          name: project?.name ?? newName ?? null,
          source_project_id: sourceId,
          counts: cloned.counts,
        }, null, 2),
      }],
    };
  }

  if (name === "set_active_project") {
    const projectId = args.project_id as string;
    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
    if (!project) {
      return { content: [{ type: "text", text: `Project "${projectId}" not found.` }], isError: true };
    }
    session.activeProjectId = projectId;
    return { content: [{ type: "text", text: `Active project set to "${project.name}" (${projectId})` }] };
  }

  if (globalFolderTools.has(name)) {
    // Pass args through untouched (move_project_to_folder reads args.project_id
    // as the subject); the context project is only a fallback for that tool.
    const result = await executeToolCall(name, args, session.activeProjectId || "");
    if (result.success) {
      publishAppEvent({ type: "folders_changed" });
      if (name === "move_project_to_folder") {
        const movedId = (args.project_id as string) || session.activeProjectId;
        if (movedId) publishAppEvent({ type: "project_updated", projectId: movedId });
      }
    }
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      isError: !result.success,
    };
  }

  const projectId = (args.project_id as string) || session.activeProjectId;
  if (!projectId) {
    return {
      content: [{ type: "text", text: "No project selected. Use set_active_project or pass project_id." }],
      isError: true,
    };
  }

  if (!exposedTools.includes(name)) {
    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }

  const toolArgs = { ...args };
  delete toolArgs.project_id;

  const result = await executeToolCall(name, toolArgs, projectId);
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    isError: !result.success,
  };
}
