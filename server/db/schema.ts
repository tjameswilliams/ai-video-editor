import { sqliteTable, text, integer, real } from "drizzle-orm/sqlite-core";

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
  // Per-track color/look treatment applied to every visible video clip on
  // the track. Intended to tone down busy footage so infographics placed on
  // a higher track pop. Clips can override via the same-named columns.
  backdropEffect: text("backdrop_effect").default("none"), // "none" | "mute" | "mono" | "dim" | "blur" | "tint"
  backdropIntensity: real("backdrop_intensity").default(0.5), // 0..1
  backdropColor: text("backdrop_color").default("#000000"),  // tint color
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
  // Chroma key (green screen)
  chromaKeyEnabled: integer("chroma_key_enabled").default(0),
  chromaKeyColor: text("chroma_key_color").default("#00ff00"),
  chromaKeySimilarity: real("chroma_key_similarity").default(0.3),
  chromaKeyBlend: real("chroma_key_blend").default(0.05),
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
  createdAt: text("created_at").notNull(),
});

export const transcriptions = sqliteTable("transcriptions", {
  id: text("id").primaryKey(),
  trackId: text("track_id").notNull().references(() => tracks.id, { onDelete: "cascade" }),
  startTime: real("start_time").notNull(),
  endTime: real("end_time").notNull(),
  text: text("text").notNull(),
  confidence: real("confidence").default(1.0),
  speaker: text("speaker"),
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
 * No TTL — invalidates only if the source clip changes.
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

export const workflows = sqliteTable("workflows", {
  id: text("id").primaryKey(),
  pluginId: text("plugin_id").notNull().default("comfyui"),
  name: text("name").notNull(),
  description: text("description").default(""), // human-readable description for the AI agent
  workflowType: text("workflow_type").notNull(), // t2v | i2v | t2i | i2i | t2m | tts | ia2v
  workflowJson: text("workflow_json"),
  promptNodeId: text("prompt_node_id"),
  outputNodeId: text("output_node_id"),
  imageInputNodeId: text("image_input_node_id"),
  audioInputNodeId: text("audio_input_node_id"),
  voiceInputNodeId: text("voice_input_node_id"),
  defaultVoiceFile: text("default_voice_file"),
  defaultCfg: real("default_cfg"),
  postfix: text("postfix").default(""),
  overrideBaseUrl: text("override_base_url"),
  isDefault: integer("is_default").default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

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
  prompt: text("prompt"),
  negativePrompt: text("negative_prompt"),
  seed: integer("seed"),
  workflowId: text("workflow_id"),
  workflowName: text("workflow_name"),
  generationTool: text("generation_tool").notNull(), // generate_video | generate_image | generate_tts | generate_audio
  generationParams: text("generation_params"), // JSON blob of all params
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

export const mcpServers = sqliteTable("mcp_servers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  command: text("command").notNull(),
  args: text("args").default("[]"),
  env: text("env").default("{}"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});
