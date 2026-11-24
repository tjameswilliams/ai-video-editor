import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";

export interface ToolBucket {
  id: string;
  label: string;
  description: string;
  alwaysOn: boolean;
  toolNames: readonly string[];
}

export const TOOL_BUCKETS: readonly ToolBucket[] = [
  {
    id: "core_inspection",
    label: "Core Inspection & Planning",
    description: "Basic project introspection and multi-step plan management. Required for the agent to orient itself.",
    alwaysOn: true,
    toolNames: [
      "get_project_status",
      "get_clip_info",
      "get_timeline_overview",
      "update_plan",
    ],
  },
  {
    id: "asset_library",
    label: "Asset Library",
    description: "List, search, inspect, tag, and regenerate generated assets. Required for the agent to reference media.",
    alwaysOn: true,
    toolNames: [
      "list_assets",
      "search_assets",
      "search_assets_semantic",
      "get_asset_info",
      "tag_asset",
      "regenerate_asset",
    ],
  },
  {
    id: "timeline_editing",
    label: "Timeline Editing",
    description: "Clip, track, and marker operations - adding, splitting, trimming, moving, deleting, speed, fade, chroma key, stylized effects (VHS, CRT, chromatic aberration), track mixing.",
    alwaysOn: false,
    toolNames: [
      "add_clip", "split_clip", "trim_clip", "move_clip", "close_track_gaps", "delete_clip",
      "duplicate_clip", "freeze_frame",
      "set_clip_speed", "set_clip_fade", "set_clip_chroma_key", "set_clip_effect", "set_clip_lock",
      "detect_silence", "remove_silence", "remove_track_silence",
      "add_track", "delete_track", "rename_track", "reorder_tracks",
      "set_track_volume", "set_track_enabled", "set_track_mute",
      "set_track_visibility", "set_track_backdrop", "set_track_effect",
      "add_marker", "list_markers", "delete_marker",
    ],
  },
  {
    id: "transitions",
    label: "Transitions",
    description: "Clip-to-clip transition effects (crossfade, wipes, slides, etc.).",
    alwaysOn: false,
    toolNames: [
      "add_transition", "update_transition", "delete_transition", "list_transitions",
    ],
  },
  {
    id: "overlays_infographics",
    label: "Overlays & Infographics",
    description: "Generic overlays, infographic components, captions and audiograms.",
    alwaysOn: false,
    toolNames: [
      "update_overlay", "delete_overlay", "list_overlays", "set_overlay_animation",
      "list_infographic_components", "add_infographic",
      "suggest_annotation_position", "annotate_item",
      "add_captions_from_transcription", "add_audiogram",
    ],
  },
  {
    id: "camera_effects",
    label: "Camera Effects",
    description: "Ken Burns zooms and interactive hotspots layered onto clips.",
    alwaysOn: false,
    toolNames: [
      "add_zoom", "update_zoom", "delete_zoom", "list_zooms", "suggest_zooms", "track_object_zoom", "upscale_zoom",
      "add_hotspot", "update_hotspot", "delete_hotspot", "list_hotspots",
    ],
  },
  {
    id: "ai_generation",
    label: "AI Generation",
    description: "Generate video, image, TTS, audio, run first-frame/last-frame workflows, and extract frames or audio.",
    alwaysOn: false,
    toolNames: [
      "generate_video", "generate_image", "generate_tts", "generate_audio",
      "run_fflf_workflow", "extract_last_frame", "extract_audio", "slice_video_tail",
      "load_workflow_skill",
    ],
  },
  {
    id: "comfyui_direct",
    label: "ComfyUI Direct",
    description: "Work with ComfyUI beyond the registered workflows: inspect installed nodes and models, run modified graphs (e.g. add a LoRA), and call ComfyUI's MCP server.",
    alwaysOn: false,
    toolNames: [
      "comfy_search_nodes", "comfy_node_info", "comfy_list_models", "comfy_get_workflow_graph",
      "comfy_upload_media", "comfy_run_graph",
      "comfy_mcp_list_tools", "comfy_mcp_tool_schema", "comfy_mcp_call",
      "write_scratch_file", "import_scratch_file",
    ],
  },
  {
    id: "custom_components",
    label: "Custom Components (Codegen)",
    description: "Bespoke Remotion components via codegen plus direct source edits. Long-running and token-heavy - leave off unless authoring.",
    alwaysOn: false,
    toolNames: [
      "create_custom_infographic",
      "read_component_source", "patch_component_source", "rewrite_component_source",
    ],
  },
  {
    id: "transcription",
    label: "Transcription",
    description: "Speech-to-text, transcript search, speaker labeling.",
    alwaysOn: false,
    toolNames: [
      "transcribe_track", "search_transcription",
      "search_transcript_semantic", "rename_speaker",
    ],
  },
  {
    id: "scene_analysis",
    label: "Scene Analysis",
    description: "Scene detection and vision-based frame descriptions of existing footage and unplaced assets.",
    alwaysOn: false,
    toolNames: [
      "analyze_scenes", "get_scene_descriptions",
      "search_scenes", "describe_frame_at",
      "describe_asset_frame", "describe_last_frame",
      "view_image",
    ],
  },
  {
    id: "web",
    label: "Web",
    description: "Web search, fetch a page, download images, and source video clips (subtitles, download spans, transcribe) into the asset library.",
    alwaysOn: false,
    toolNames: [
      "web_search", "fetch_webpage", "download_image",
      "fetch_video_subtitles", "download_video", "transcribe_media_file",
    ],
  },
  {
    id: "export",
    label: "Export",
    description: "Compose and render the final video.",
    alwaysOn: false,
    toolNames: ["compose_and_export"],
  },
  {
    id: "workspace_organization",
    label: "Workspace Organization",
    description: "List projects and organize them into folders - create, rename, and delete folders and move projects between them.",
    alwaysOn: false,
    toolNames: [
      "list_projects",
      "list_folders",
      "create_folder",
      "rename_folder",
      "delete_folder",
      "move_project_to_folder",
    ],
  },
] as const;

export const ALWAYS_ON_BUCKET_IDS: ReadonlySet<string> = new Set(
  TOOL_BUCKETS.filter((b) => b.alwaysOn).map((b) => b.id),
);

let cachedToolToBucket: Map<string, string> | null = null;
function getToolNameToBucketId(): Map<string, string> {
  if (cachedToolToBucket) return cachedToolToBucket;
  const map = new Map<string, string>();
  for (const bucket of TOOL_BUCKETS) {
    for (const name of bucket.toolNames) map.set(name, bucket.id);
  }
  cachedToolToBucket = map;
  return map;
}

export function parseDisabledToolBuckets(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
  } catch {
    return [];
  }
}

export async function getDisabledToolBuckets(projectId: string): Promise<Set<string>> {
  const [row] = await db.select({ disabled: schema.projects.disabledToolBuckets })
    .from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!row) return new Set();
  return new Set(parseDisabledToolBuckets(row.disabled).filter((id) => !ALWAYS_ON_BUCKET_IDS.has(id)));
}

export async function setDisabledToolBuckets(projectId: string, bucketIds: string[]): Promise<string[]> {
  const validIds = new Set(TOOL_BUCKETS.map((b) => b.id));
  const sanitized = Array.from(new Set(
    bucketIds.filter((id) => typeof id === "string" && validIds.has(id) && !ALWAYS_ON_BUCKET_IDS.has(id)),
  )).sort();
  await db.update(schema.projects)
    .set({ disabledToolBuckets: JSON.stringify(sanitized), updatedAt: new Date().toISOString() })
    .where(eq(schema.projects.id, projectId));
  return sanitized;
}

type ToolDef = { type: "function"; function: { name: string; description?: string; parameters?: unknown } };

export function filterToolsByBuckets<T extends ToolDef>(tools: T[], disabledBucketIds: Set<string>): T[] {
  if (disabledBucketIds.size === 0) return tools;
  const nameToBucket = getToolNameToBucketId();
  return tools.filter((tool) => {
    const bucketId = nameToBucket.get(tool.function.name);
    if (!bucketId) return true;
    return !disabledBucketIds.has(bucketId);
  });
}
