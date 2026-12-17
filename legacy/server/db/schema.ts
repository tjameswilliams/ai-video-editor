import { sqliteTable, text, integer, real, primaryKey, index } from "drizzle-orm/sqlite-core";

export const folders = sqliteTable("folders", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  parentId: text("parent_id"),
  order: integer("order").default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").default(""),
  folderId: text("folder_id").references(() => folders.id, { onDelete: "set null" }),
  frameRate: real("frame_rate").default(30),
  resolution: text("resolution").default("1920x1080"),
  // JSON array of tool-bucket ids the agent should NOT see for this project.
  // See server/lib/toolBuckets.ts. Empty array = all buckets on (default for new projects).
  disabledToolBuckets: text("disabled_tool_buckets").notNull().default("[]"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const tracks = sqliteTable("tracks", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  type: text("type").notNull(), // "video" | "audio" | "graphics"
  order: integer("order").default(0),
  volume: real("volume").default(1.0),
  muted: integer("muted").default(0),
  solo: integer("solo").default(0),
  locked: integer("locked").default(0),
  visible: integer("visible").default(1),
  color: text("color").default("#3b82f6"),
  // When 1, this track's video clips are offered as source material in the
  // reaction recorder's queue (in addition to the AI clip-hunt review track).
  // Toggled manually from the track context menu.
  reactionSource: integer("reaction_source").default(0),
  // Per-track color/look treatment applied to every visible video clip on
  // the track. Intended to tone down busy footage so infographics placed on
  // a higher track pop. Clips can override via the same-named columns.
  backdropEffect: text("backdrop_effect").default("none"), // "none" | "mute" | "mono" | "dim" | "blur" | "tint"
  backdropIntensity: real("backdrop_intensity").default(0.5), // 0..1
  backdropColor: text("backdrop_color").default("#000000"),  // tint color
  // Track-level GPU effects applied to every video clip unless the clip
  // switches the same effect on itself (infographics/clipEffects.ts).
  chromaKeyEnabled: integer("chroma_key_enabled").default(0),
  chromaKeyColor: text("chroma_key_color").default("#00ff00"),
  chromaKeySimilarity: real("chroma_key_similarity").default(0.3),
  chromaKeyBlend: real("chroma_key_blend").default(0.05),
  chromaticAberration: real("chromatic_aberration").default(0),
  chromaticAberrationAngle: real("chromatic_aberration_angle").default(0),
  vhsEnabled: integer("vhs_enabled").default(0),
  vhsGrain: real("vhs_grain").default(0.5),
  vhsBleed: real("vhs_bleed").default(0.5),
  vhsTracking: real("vhs_tracking").default(0.3),
  crtEnabled: integer("crt_enabled").default(0),
  crtIntensity: real("crt_intensity").default(0.6),
  crtTint: real("crt_tint").default(0.8),
  // Extended effect set (color correction, looks, region blur, glitch, film, duotone, posterize, halftone, motion, letterbox)
  ccEnabled: integer("cc_enabled").default(0),
  ccExposure: real("cc_exposure").default(0),
  ccContrast: real("cc_contrast").default(0),
  ccSaturation: real("cc_saturation").default(0),
  ccTemperature: real("cc_temperature").default(0),
  ccTint: real("cc_tint").default(0),
  ccVignette: real("cc_vignette").default(0),
  lookPreset: text("look_preset").default("none"),
  lookStrength: real("look_strength").default(1),
  regionEnabled: integer("region_enabled").default(0),
  regionMode: text("region_mode").default("pixelate"),
  regionX: real("region_x").default(35),
  regionY: real("region_y").default(35),
  regionWidth: real("region_width").default(30),
  regionHeight: real("region_height").default(30),
  regionAmount: real("region_amount").default(0.6),
  glitchEnabled: integer("glitch_enabled").default(0),
  glitchAmount: real("glitch_amount").default(0.5),
  glitchBlocks: real("glitch_blocks").default(0.5),
  filmEnabled: integer("film_enabled").default(0),
  filmSepia: real("film_sepia").default(0.7),
  filmScratches: real("film_scratches").default(0.5),
  filmFlicker: real("film_flicker").default(0.4),
  filmJitter: real("film_jitter").default(0.3),
  duotoneEnabled: integer("duotone_enabled").default(0),
  duotoneShadow: text("duotone_shadow").default("#1a1446"),
  duotoneHighlight: text("duotone_highlight").default("#ff6b35"),
  posterizeLevels: integer("posterize_levels").default(0),
  halftoneEnabled: integer("halftone_enabled").default(0),
  halftoneSize: real("halftone_size").default(0.3),
  motionShake: real("motion_shake").default(0),
  motionShakeSpeed: real("motion_shake_speed").default(0.5),
  motionPulse: real("motion_pulse").default(0),
  motionPulseRate: real("motion_pulse_rate").default(2),
  letterboxRatio: real("letterbox_ratio").default(0),
  compressionEnabled: integer("compression_enabled").default(0),
  compressionAmount: real("compression_amount").default(0.6),
  compressionBlockSize: real("compression_block_size").default(0.4),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const clips = sqliteTable("clips", {
  id: text("id").primaryKey(),
  trackId: text("track_id").notNull().references(() => tracks.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // "video" | "audio"
  filePath: text("file_path").notNull(),
  fileName: text("file_name").notNull(),
  duration: real("duration").default(0),
  trimStart: real("trim_start").default(0),
  trimEnd: real("trim_end"),
  offset: real("offset").default(0),
  order: integer("order").default(0),
  // Video-specific
  width: integer("width"),
  height: integer("height"),
  frameRate: real("frame_rate"),
  codec: text("codec"),
  thumbnailsPath: text("thumbnails_path"),
  // Audio-specific
  sampleRate: integer("sample_rate"),
  channels: integer("channels"),
  format: text("format"),
  waveformData: text("waveform_data"),
  // Linked audio (extracted from video)
  linkedClipId: text("linked_clip_id"),
  locked: integer("locked").default(0), // 1 = sync-locked to linked video clip
  // Audio muted (e.g. after extracting audio from video)
  audioMuted: integer("audio_muted").default(0),
  // Per-clip volume (0.0 - 2.0, default 1.0)
  volume: real("volume").default(1.0),
  // Speed & effects
  speed: real("speed").default(1.0),
  preservePitch: integer("preserve_pitch").default(1),
  speedRampIn: real("speed_ramp_in").default(0),
  speedRampOut: real("speed_ramp_out").default(0),
  fadeIn: real("fade_in").default(0),
  fadeOut: real("fade_out").default(0),
  // Canvas position & size (percentage-based, like overlays)
  canvasX: real("canvas_x").default(50),       // center x (0-100)
  canvasY: real("canvas_y").default(50),       // center y (0-100)
  canvasWidth: real("canvas_width").default(100),  // width as % of output
  canvasHeight: real("canvas_height").default(100), // height as % of output
  // Orientation fixes and reverse playback
  flipH: integer("flip_h").default(0),      // 1 = mirror horizontally
  flipV: integer("flip_v").default(0),      // 1 = flip vertically
  rotation: integer("rotation").default(0), // clockwise degrees: 0 | 90 | 180 | 270
  reverse: integer("reverse").default(0),   // 1 = play video backwards (audio stays forward)
  // Chroma key (green screen)
  chromaKeyEnabled: integer("chroma_key_enabled").default(0),
  chromaKeyColor: text("chroma_key_color").default("#00ff00"),
  chromaKeySimilarity: real("chroma_key_similarity").default(0.3),
  chromaKeyBlend: real("chroma_key_blend").default(0.05),
  // GPU shader effects (client/src/lib/effects/registry.ts). Baked into an
  // H.264 intermediate by the client before export.
  chromaticAberration: real("chromatic_aberration").default(0),      // 0..1 amount, 0 = off
  chromaticAberrationAngle: real("chromatic_aberration_angle").default(0), // degrees
  vhsEnabled: integer("vhs_enabled").default(0),
  vhsGrain: real("vhs_grain").default(0.5),
  vhsBleed: real("vhs_bleed").default(0.5),
  vhsTracking: real("vhs_tracking").default(0.3),
  crtEnabled: integer("crt_enabled").default(0),
  crtIntensity: real("crt_intensity").default(0.6),
  crtTint: real("crt_tint").default(0.8),
  // Extended effect set, see tracks/clips comment above
  ccEnabled: integer("cc_enabled").default(0),
  ccExposure: real("cc_exposure").default(0),
  ccContrast: real("cc_contrast").default(0),
  ccSaturation: real("cc_saturation").default(0),
  ccTemperature: real("cc_temperature").default(0),
  ccTint: real("cc_tint").default(0),
  ccVignette: real("cc_vignette").default(0),
  lookPreset: text("look_preset").default("none"),
  lookStrength: real("look_strength").default(1),
  regionEnabled: integer("region_enabled").default(0),
  regionMode: text("region_mode").default("pixelate"),
  regionX: real("region_x").default(35),
  regionY: real("region_y").default(35),
  regionWidth: real("region_width").default(30),
  regionHeight: real("region_height").default(30),
  regionAmount: real("region_amount").default(0.6),
  glitchEnabled: integer("glitch_enabled").default(0),
  glitchAmount: real("glitch_amount").default(0.5),
  glitchBlocks: real("glitch_blocks").default(0.5),
  filmEnabled: integer("film_enabled").default(0),
  filmSepia: real("film_sepia").default(0.7),
  filmScratches: real("film_scratches").default(0.5),
  filmFlicker: real("film_flicker").default(0.4),
  filmJitter: real("film_jitter").default(0.3),
  duotoneEnabled: integer("duotone_enabled").default(0),
  duotoneShadow: text("duotone_shadow").default("#1a1446"),
  duotoneHighlight: text("duotone_highlight").default("#ff6b35"),
  posterizeLevels: integer("posterize_levels").default(0),
  halftoneEnabled: integer("halftone_enabled").default(0),
  halftoneSize: real("halftone_size").default(0.3),
  motionShake: real("motion_shake").default(0),
  motionShakeSpeed: real("motion_shake_speed").default(0.5),
  motionPulse: real("motion_pulse").default(0),
  motionPulseRate: real("motion_pulse_rate").default(2),
  letterboxRatio: real("letterbox_ratio").default(0),
  compressionEnabled: integer("compression_enabled").default(0),
  compressionAmount: real("compression_amount").default(0.6),
  compressionBlockSize: real("compression_block_size").default(0.4),
  // Per-clip override of the track's backdrop look. Null = inherit from track.
  backdropEffect: text("backdrop_effect"),
  backdropIntensity: real("backdrop_intensity"),
  backdropColor: text("backdrop_color"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const overlays = sqliteTable("overlays", {
  id: text("id").primaryKey(),
  trackId: text("track_id").notNull().references(() => tracks.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // "text" | "shape" | "image"
  // Infographic component id (e.g. "text.basic", "callout.circle"). Backfilled
  // from `type` on first boot for legacy rows; see server/lib/overlayMigration.ts.
  component: text("component"),
  // Bumped when a component's prop shape changes in a way that invalidates
  // the content-addressed render cache (infographics/manifest.ts).
  schemaVersion: integer("schema_version").default(1),
  name: text("name").default(""),
  // Timing
  startTime: real("start_time").notNull().default(0),
  endTime: real("end_time").notNull().default(5),
  // Position (percentage-based 0-100)
  x: real("x").default(50),
  y: real("y").default(50),
  width: real("width").default(50),
  height: real("height").default(10),
  rotation: real("rotation").default(0),
  opacity: real("opacity").default(1),
  anchorX: real("anchor_x").default(0.5),
  anchorY: real("anchor_y").default(0.5),
  // Type-specific properties (JSON)
  properties: text("properties").notNull().default("{}"),
  // Animation presets
  enterAnimation: text("enter_animation").default("none"),
  exitAnimation: text("exit_animation").default("none"),
  enterDuration: real("enter_duration").default(0.5),
  exitDuration: real("exit_duration").default(0.5),
  // Keyframes (JSON array)
  keyframes: text("keyframes").default("[]"),
  order: integer("order").default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const chatMessages = sqliteTable("chat_messages", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  role: text("role").notNull(),
  content: text("content").notNull(),
  thinking: text("thinking"),
  toolCalls: text("tool_calls"),
  segments: text("segments"),
  // "streaming" while a background agent run is still producing this assistant
  // message; "complete" once finalized. Lets a reconnecting client tell an
  // in-flight row from a finished one, and boot reconciliation flip orphans.
  status: text("status").notNull().default("complete"),
  // JSON array of { url, name, type } for files attached to a user turn, so
  // the chat pane can show them again after a reload (and for turns that
  // arrived over the external-agent MCP surface, which the client never saw).
  attachments: text("attachments"),
  createdAt: text("created_at").notNull(),
});

/**
 * One background agent run = one streamed assistant turn, decoupled from the
 * HTTP request that started it (see server/lib/agentRuns.ts). The durable row
 * lets the client discover still-running work after navigating away, and lets
 * boot reconciliation mark runs orphaned by a restart as "interrupted".
 */
export const agentRuns = sqliteTable("agent_runs", {
  id: text("id").primaryKey(),
  scope: text("scope").notNull(),                 // "project" (only detached scope for now)
  conversationId: text("conversation_id").notNull(),
  projectId: text("project_id"),
  status: text("status").notNull().default("running"), // running | complete | error | cancelled | interrupted
  assistantMsgId: text("assistant_msg_id"),
  error: text("error"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [index("ix_agent_runs_project_status").on(t.projectId, t.status)]);

export const transcriptions = sqliteTable("transcriptions", {
  id: text("id").primaryKey(),
  trackId: text("track_id").notNull().references(() => tracks.id, { onDelete: "cascade" }),
  startTime: real("start_time").notNull(),
  endTime: real("end_time").notNull(),
  text: text("text").notNull(),
  confidence: real("confidence").default(1.0),
  speaker: text("speaker"),
  // JSON array of per-word timings ({text,start,end}) in SOURCE-FILE seconds.
  // Null for legacy rows / providers without word granularity.
  words: text("words"),
  createdAt: text("created_at").notNull(),
});

export const transcriptionEmbeddings = sqliteTable("transcription_embeddings", {
  id: text("id").primaryKey(),
  trackId: text("track_id").notNull().references(() => tracks.id, { onDelete: "cascade" }),
  segmentIds: text("segment_ids").notNull(),
  startTime: real("start_time").notNull(),
  endTime: real("end_time").notNull(),
  text: text("text").notNull(),
  embedding: text("embedding").notNull(),
  createdAt: text("created_at").notNull(),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const undoActions = sqliteTable("undo_actions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  groupId: text("group_id").notNull(),
  groupLabel: text("group_label").notNull(),
  seq: integer("seq").notNull(),
  toolName: text("tool_name").notNull(),
  source: text("source").notNull(),
  beforeState: text("before_state").notNull(),
  afterState: text("after_state").notNull(),
  fileBackups: text("file_backups"),
  filesCreated: text("files_created"),
  undone: integer("undone").default(0),
  createdAt: text("created_at").notNull(),
});

export const markers = sqliteTable("markers", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  time: real("time").notNull(),
  name: text("name").default("Marker"),
  color: text("color").default("#fbbf24"),
  createdAt: text("created_at").notNull(),
});

/**
 * Cache of vision-LLM bounding-box lookups for a specific clip+time+target.
 * Populated by suggest_annotation_position (server/lib/tools/infographicOps.ts)
 * so repeated "circle the red car at 0:04" requests don't re-invoke vision.
 * No TTL - invalidates only if the source clip changes.
 */
export const annotationSuggestions = sqliteTable("annotation_suggestions", {
  id: text("id").primaryKey(),
  clipId: text("clip_id").notNull(),
  time: real("time").notNull(),
  targetHash: text("target_hash").notNull(), // sha256(targetDescription)
  targetDescription: text("target_description").notNull(),
  x: real("x").notNull(),
  y: real("y").notNull(),
  width: real("width").notNull(),
  height: real("height").notNull(),
  confidence: text("confidence").notNull(), // "high" | "medium" | "low"
  reasoning: text("reasoning").default(""),
  createdAt: text("created_at").notNull(),
});

export const sceneDescriptions = sqliteTable("scene_descriptions", {
  id: text("id").primaryKey(),
  trackId: text("track_id").notNull().references(() => tracks.id, { onDelete: "cascade" }),
  clipId: text("clip_id").notNull(),
  time: real("time").notNull(),
  frameFilePath: text("frame_file_path").notNull(),
  description: text("description").default(""),
  tags: text("tags").default("[]"),
  createdAt: text("created_at").notNull(),
});

export const transitions = sqliteTable("transitions", {
  id: text("id").primaryKey(),
  trackId: text("track_id").notNull().references(() => tracks.id, { onDelete: "cascade" }),
  clipAId: text("clip_a_id").notNull(),
  clipBId: text("clip_b_id").notNull(),
  type: text("type").notNull().default("crossfade"), // crossfade|fadeBlack|wipeLeft|wipeRight|wipeUp|wipeDown|slideLeft|slideRight|slideUp|slideDown|zoomIn|push
  duration: real("duration").default(1.0),
  easing: text("easing").default("linear"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Per-clip "zoom cut" regions: a window during which the clip pixels are
 * zoomed into a target point and then back out. Times are in clip *output*
 * seconds (post-speed-ramp, relative to clip start) so they survive offset
 * moves. Multiple regions per clip allowed but must not overlap.
 */
/**
 * When an effect applies within a clip (clip-output seconds) or a track
 * (timeline seconds), with transition in/out. See infographics/effectWindows.ts.
 */
export const effectWindows = sqliteTable("effect_windows", {
  id: text("id").primaryKey(),
  clipId: text("clip_id").references(() => clips.id, { onDelete: "cascade" }),
  trackId: text("track_id").references(() => tracks.id, { onDelete: "cascade" }),
  effect: text("effect").notNull(), // effect group id, e.g. "glitch"
  startTime: real("start_time").notNull(),
  endTime: real("end_time").notNull(),
  transitionIn: real("transition_in").default(0.5),
  transitionOut: real("transition_out").default(0.5),
  easing: text("easing").default("easeInOut"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at"),
}, (t) => ({
  clipIdx: index("effect_windows_clip_idx").on(t.clipId),
  trackIdx: index("effect_windows_track_idx").on(t.trackId),
}));

export const clipZooms = sqliteTable("clip_zooms", {
  id: text("id").primaryKey(),
  clipId: text("clip_id").notNull().references(() => clips.id, { onDelete: "cascade" }),
  startTime: real("start_time").notNull(),
  endTime: real("end_time").notNull(),
  transitionIn: real("transition_in").default(0.4),   // zoom-in animation duration
  transitionOut: real("transition_out").default(0.4), // zoom-out animation duration
  targetX: real("target_x").default(50),  // 0-100 % of post-pad frame, center of zoom
  targetY: real("target_y").default(50),
  scale: real("scale").default(2.0),      // 1.0 = no zoom
  easing: text("easing").default("easeInOut"), // linear | easeIn | easeOut | easeInOut
  order: integer("order").default(0),
  // JSON array of hotspot IDs that produced this zoom (null = manual, not derived).
  // Regeneration only deletes/recreates rows where this is non-null, so manually
  // placed zooms survive a hotspot edit.
  sourceHotspotIds: text("source_hotspot_ids"),
  // Tracked zoom: JSON ZoomTrack (see infographics/zoom.ts) of the followed
  // object, in source seconds and % of the source frame. Null = fixed target.
  trackPath: text("track_path"),
  // Auto-size: keep the tracked object at this % of the frame, with `scale`
  // as the upper bound. Null = hold `scale` for the whole region.
  trackFill: real("track_fill"),
  // Position smoothing (gaussian sigma, output seconds) applied to the track.
  trackSmoothing: real("track_smoothing").default(0.1),
  // Clip holding the AI-upscaled version of this zoom (server/lib/zoomUpscale.ts),
  // placed on a track above the original. Null when the zoom is not upscaled.
  upscaledClipId: text("upscaled_clip_id"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [index("ix_clip_zooms_clip").on(t.clipId)]);

/**
 * User-placed "hotspot" annotations on a clip - points at (time, x, y) marked
 * as a click / typing / scroll / look-here moment. Hotspots are the source of
 * truth for derived zoom regions in `clip_zooms` (see hotspotRegenerate.ts).
 * Editing a hotspot regenerates its zoom region; deleting deletes it.
 */
export const hotspots = sqliteTable("hotspots", {
  id: text("id").primaryKey(),
  clipId: text("clip_id").notNull().references(() => clips.id, { onDelete: "cascade" }),
  time: real("time").notNull(),
  targetX: real("target_x").notNull(),
  targetY: real("target_y").notNull(),
  kind: text("kind").notNull().default("click"), // click | typing | scroll | look
  // Zoom-region params, defaulted from kind on insert; user-editable.
  scale: real("scale").default(2.3),
  preRoll: real("pre_roll").default(0.5),
  holdAfter: real("hold_after").default(1.5),
  transitionIn: real("transition_in").default(0.3),
  transitionOut: real("transition_out").default(0.55),
  easing: text("easing").default("easeInOut"),
  enabled: integer("enabled").default(1),
  label: text("label").default(""),
  order: integer("order").default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [index("ix_hotspots_clip").on(t.clipId)]);

export const workflows = sqliteTable("workflows", {
  id: text("id").primaryKey(),
  pluginId: text("plugin_id").notNull().default("comfyui"),
  name: text("name").notNull(),
  description: text("description").default(""), // human-readable description for the AI agent
  // See server/lib/workflowTypes.ts for the canonical list and semantics.
  // t2v | i2v | fflf | ia2v | t2va | i2va | t2i | i2i | t2m | tts
  // The *va types emit their own synchronized audio; ia2v consumes audio.
  workflowType: text("workflow_type").notNull(),
  workflowJson: text("workflow_json"),
  promptNodeId: text("prompt_node_id"),
  outputNodeId: text("output_node_id"),
  imageInputNodeId: text("image_input_node_id"),
  endImageInputNodeId: text("end_image_input_node_id"),
  audioInputNodeId: text("audio_input_node_id"),
  voiceInputNodeId: text("voice_input_node_id"),
  defaultVoiceFile: text("default_voice_file"),
  defaultCfg: real("default_cfg"),
  postfix: text("postfix").default(""),
  overrideBaseUrl: text("override_base_url"),
  // Number of trailing video frames to drop after generation. Many VL/video
  // models produce 1-3 garbage frames at the tail; setting this per-workflow
  // lets us silently trim them before the asset is registered.
  trimEndFrames: integer("trim_end_frames").default(0),
  // Declarative input map (JSON: WorkflowInputMap). When present it supersedes
  // the *NodeId columns above: injection is driven field-by-field off this map
  // instead of the class-name heuristics in analyzeWorkflow, and each field
  // carries an explicit requirement level so the agent knows what to set and
  // when. Null on legacy rows, which keep the heuristic path verbatim.
  inputMap: text("input_map"),
  // none | draft | confirmed. "draft" means a mapping session produced a map
  // the user hasn't accepted yet - the map is NOT used for generation until
  // it's confirmed, so an abandoned session can never change render behavior.
  mapStatus: text("map_status").default("none"),
  isDefault: integer("is_default").default(0),
  // The workflow's SKILL (see server/lib/skillAgent.ts), researched from
  // current prompting guidance for its models:
  //   usageNotes  - "when to use this workflow", shown in the catalog every turn
  //   promptGuide - the full prompting playbook, loaded via load_workflow_skill
  usageNotes: text("usage_notes"),
  promptGuide: text("prompt_guide"),
  // none | building | ready | error
  skillStatus: text("skill_status").notNull().default("none"),
  skillSources: text("skill_sources"), // JSON [{ title, url }]
  skillError: text("skill_error"),
  skillUpdatedAt: text("skill_updated_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * One interactive field-mapping conversation against one workflow. The draft
 * map and transcript live here rather than on the agent-run registry: a session
 * is long-lived and human-paced (the agent ends its turn to ask a question and
 * may wait minutes for an answer), so it needs to survive a dropped SSE
 * connection or an app restart. Reopening the panel resumes from this row.
 */
export const workflowMapSessions = sqliteTable("workflow_map_sessions", {
  id: text("id").primaryKey(),
  workflowId: text("workflow_id").notNull().references(() => workflows.id, { onDelete: "cascade" }),
  // open | accepted | abandoned
  status: text("status").notNull().default("open"),
  // The map under construction (JSON: WorkflowInputMap). Copied onto
  // workflows.inputMap only when the user accepts.
  draftMap: text("draft_map").notNull().default("{}"),
  // Full agent transcript (JSON: AgenticMessage[]) so a resumed session keeps
  // the reasoning that produced the draft, not just its result.
  messages: text("messages").notNull().default("[]"),
  // Why the session was opened - "upload" | "replace" | "manual" | "failure".
  // "failure" sessions also carry the generation error in openingContext.
  trigger: text("trigger").notNull().default("manual"),
  openingContext: text("opening_context"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [index("ix_wf_map_sessions_workflow").on(t.workflowId)]);

export const pluginConfigs = sqliteTable("plugin_configs", {
  id: text("id").primaryKey(),
  pluginId: text("plugin_id").notNull(),
  key: text("key").notNull(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const plans = sqliteTable("plans", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  status: text("status").notNull().default("draft"), // draft | approved | executing | completed | cancelled
  steps: text("steps").notNull().default("[]"), // JSON: PlanStep[]
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const assets = sqliteTable("assets", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // "video" | "image" | "tts" | "audio"
  filePath: text("file_path").notNull(),
  fileName: text("file_name").notNull(),
  description: text("description").default(""),
  prompt: text("prompt"),
  negativePrompt: text("negative_prompt"),
  seed: integer("seed"),
  workflowId: text("workflow_id"),
  workflowName: text("workflow_name"),
  generationTool: text("generation_tool").notNull(), // generate_video | generate_image | generate_tts | generate_audio
  generationParams: text("generation_params"), // JSON blob of all params
  // Full prepared workflow JSON sent to the generator (e.g. ComfyUI prompt
  // payload) after our pre-flight mutations. Lets users inspect exactly what
  // the model ran when output quality diverges from a manual run.
  executedWorkflowJson: text("executed_workflow_json"),
  sourceAssetIds: text("source_asset_ids"), // JSON array of parent asset IDs
  sourceClipId: text("source_clip_id"),
  duration: real("duration"),
  width: integer("width"),
  height: integer("height"),
  fileSize: integer("file_size"),
  tags: text("tags").default("[]"),
  favorite: integer("favorite").default(0),
  onTimeline: integer("on_timeline").default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const assetEmbeddings = sqliteTable("asset_embeddings", {
  id: text("id").primaryKey(),
  assetId: text("asset_id").notNull().references(() => assets.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  embedding: text("embedding").notNull(),
  createdAt: text("created_at").notNull(),
});

/**
 * A named external-agent connection: a bearer token an outside MCP client
 * (Claude Code, Cursor, a custom agent) presents to the /mcp endpoint, plus
 * which capability surface it gets. The token is stored in plaintext on
 * purpose: this is a local single-user app where the DB file is the trust
 * boundary (every LLM API key in `settings` has the same posture), and the
 * settings UI must be able to re-show the token in config snippets later.
 */
export const externalAgentConnections = sqliteTable("external_agent_connections", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  token: text("token").notNull().unique(),
  // "tools" (direct editor tools) | "agent" (drive the in-app chat agent) | "both"
  mode: text("mode").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  lastUsedAt: text("last_used_at"),
});

export const mcpServers = sqliteTable("mcp_servers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  command: text("command").notNull(),
  args: text("args").default("[]"),
  env: text("env").default("{}"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  // null for user-added servers (their tools are flattened into the agent's
  // tool list). "comfyui" marks the first-party ComfyUI MCP row, reached only
  // through the comfy_mcp_* meta-tools (see server/lib/mcp/comfyMcp.ts).
  role: text("role"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * A named brand bundle: markdown doc + tagged brand assets + reusable Remotion
 * animations. Can be attached to 0..N projects to inject brand context into
 * that project's LLM system prompt.
 */
export const styleguides = sqliteTable("styleguides", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").default(""),
  markdown: text("markdown").notNull().default(""),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Brand asset attached to a styleguide (logo, wordmark, etc.). Stores its own
 * file metadata rather than FKing to `assets` because brand assets aren't
 * project-scoped - they belong to the styleguide and can be reused anywhere.
 */
export const styleguideAssets = sqliteTable("styleguide_assets", {
  id: text("id").primaryKey(),
  styleguideId: text("styleguide_id").notNull()
    .references(() => styleguides.id, { onDelete: "cascade" }),
  filePath: text("file_path").notNull(),
  fileName: text("file_name").notNull(),
  mimeType: text("mime_type"),
  fileSize: integer("file_size"),
  role: text("role").notNull(),
  label: text("label").default(""),
  order: integer("order").default(0),
  createdAt: text("created_at").notNull(),
});

/**
 * A reusable Remotion animation tied to a styleguide. The underlying component
 * lives on disk at `infographics/custom/<componentHash>/` - this row names it
 * and scopes it to a styleguide so the LLM can reference it by slug.
 */
export const styleguideAnimations = sqliteTable("styleguide_animations", {
  id: text("id").primaryKey(),
  styleguideId: text("styleguide_id").notNull()
    .references(() => styleguides.id, { onDelete: "cascade" }),
  componentHash: text("component_hash").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  description: text("description").default(""),
  brief: text("brief").notNull(),
  defaultDurationSeconds: real("default_duration_seconds").default(3),
  previewPath: text("preview_path"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Many-to-many attachment of styleguides to projects. When a styleguide is
 * attached, its markdown + asset refs + named animations are injected into
 * that project's LLM system prompt.
 */
export const projectStyleguides = sqliteTable("project_styleguides", {
  projectId: text("project_id").notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  styleguideId: text("styleguide_id").notNull()
    .references(() => styleguides.id, { onDelete: "cascade" }),
  attachedAt: text("attached_at").notNull(),
}, (t) => [
  primaryKey({ columns: [t.projectId, t.styleguideId] }),
]);

/**
 * Chat message history for the styleguide-editing conversation. Separate from
 * `chatMessages` (which is project-scoped) so the two contexts don't bleed.
 */
export const styleguideChatMessages = sqliteTable("styleguide_chat_messages", {
  id: text("id").primaryKey(),
  styleguideId: text("styleguide_id").notNull()
    .references(() => styleguides.id, { onDelete: "cascade" }),
  role: text("role").notNull(),
  content: text("content").notNull(),
  thinking: text("thinking"),
  toolCalls: text("tool_calls"),
  segments: text("segments"),
  createdAt: text("created_at").notNull(),
});

/**
 * Chat history scoped to a single custom.<hash> Remotion component, so users
 * can iterate with the LLM on one animation without project-wide noise. Keyed
 * by hash because the artifact is the on-disk source - overlays and styleguide
 * animations referencing the same hash share the conversation. No FK: the
 * component lives under infographics/custom/<hash>/, not in the DB. Cleanup
 * happens in removeCustomComponent when the last reference goes away.
 */
export const componentChatMessages = sqliteTable("component_chat_messages", {
  id: text("id").primaryKey(),
  componentHash: text("component_hash").notNull(),
  role: text("role").notNull(),
  content: text("content").notNull(),
  thinking: text("thinking"),
  toolCalls: text("tool_calls"),
  segments: text("segments"),
  createdAt: text("created_at").notNull(),
}, (t) => [
  index("ix_component_chat_messages_hash").on(t.componentHash),
]);
