export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface Asset {
  id: string;
  projectId: string;
  type: string; // "video" | "image" | "tts" | "audio"
  filePath: string;
  fileName: string;
  description: string | null;
  prompt: string | null;
  negativePrompt: string | null;
  seed: number | null;
  workflowId: string | null;
  workflowName: string | null;
  generationTool: string;
  generationParams: string | null;
  // Full prepared workflow JSON sent to the generator. Only populated on
  // single-asset GET; stripped from list/search responses to keep payloads
  // light.
  executedWorkflowJson?: string | null;
  sourceAssetIds: string | null;
  sourceClipId: string | null;
  duration: number | null;
  width: number | null;
  height: number | null;
  fileSize: number | null;
  tags: string;
  favorite: number;
  onTimeline: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Server-resolved generation provenance for a focused clip or image overlay.
 * Null when the focused item is a user upload (no matching generated asset).
 * Mirrors `ProvenanceSummary` in server/lib/assetProvenance.ts.
 */
export interface AssetProvenance {
  assetId: string;
  generationTool: string;
  prompt: string | null;
  negativePrompt: string | null;
  seed: number | null;
  workflowId: string | null;
  workflowName: string | null;
  generationParams: Record<string, unknown> | null;
  sourceClipId: string | null;
  sourceAssetIds: string[];
  filePath: string;
  type: string;
  updatedAt: string;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  folderId: string | null;
  frameRate: number | null;
  resolution: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Track {
  id: string;
  projectId: string;
  name: string;
  type: string; // "video" | "audio" | "graphics"
  order: number | null;
  volume: number | null;
  muted: number | null;
  solo: number | null;
  locked: number | null;
  visible: number | null;
  color: string | null;
  /** 1 = this track's video clips are offered as reaction-recording sources. */
  reactionSource?: number | null;
  /** Per-track look treatment applied to every video clip. Clip-level override wins if set. */
  backdropEffect?: string | null;   // "none" | "mute" | "mono" | "dim" | "blur" | "tint"
  backdropIntensity?: number | null; // 0..1
  backdropColor?: string | null;
  /** Track-level GPU effects (same fields as Clip). A clip that enables an
   * effect overrides the track's settings for that effect. */
  chromaKeyEnabled?: number | null;
  chromaKeyColor?: string | null;
  chromaKeySimilarity?: number | null;
  chromaKeyBlend?: number | null;
  chromaticAberration?: number | null;
  chromaticAberrationAngle?: number | null;
  vhsEnabled?: number | null;
  vhsGrain?: number | null;
  vhsBleed?: number | null;
  vhsTracking?: number | null;
  crtEnabled?: number | null;
  crtIntensity?: number | null;
  crtTint?: number | null;
  ccEnabled?: number | null;
  ccExposure?: number | null;
  ccContrast?: number | null;
  ccSaturation?: number | null;
  ccTemperature?: number | null;
  ccTint?: number | null;
  ccVignette?: number | null;
  lookPreset?: string | null;
  lookStrength?: number | null;
  regionEnabled?: number | null;
  regionMode?: string | null;
  regionX?: number | null;
  regionY?: number | null;
  regionWidth?: number | null;
  regionHeight?: number | null;
  regionAmount?: number | null;
  glitchEnabled?: number | null;
  glitchAmount?: number | null;
  glitchBlocks?: number | null;
  filmEnabled?: number | null;
  filmSepia?: number | null;
  filmScratches?: number | null;
  filmFlicker?: number | null;
  filmJitter?: number | null;
  duotoneEnabled?: number | null;
  duotoneShadow?: string | null;
  duotoneHighlight?: string | null;
  posterizeLevels?: number | null;
  halftoneEnabled?: number | null;
  halftoneSize?: number | null;
  motionShake?: number | null;
  motionShakeSpeed?: number | null;
  motionPulse?: number | null;
  motionPulseRate?: number | null;
  letterboxRatio?: number | null;
  compressionEnabled?: number | null;
  compressionAmount?: number | null;
  compressionBlockSize?: number | null;
  clips: Clip[];
  overlays?: Overlay[];
  transitions?: Transition[];
  /** Effect timing windows on this track (timeline seconds). */
  effectWindows?: EffectWindow[];
  createdAt: string;
  updatedAt: string;
}

export interface Transition {
  id: string;
  trackId: string;
  clipAId: string;
  clipBId: string;
  type: string;
  duration: number;
  easing: string;
  createdAt: string;
  updatedAt: string;
}

export interface Clip {
  id: string;
  trackId: string;
  type: string;
  filePath: string;
  fileName: string;
  duration: number | null;
  trimStart: number | null;
  trimEnd: number | null;
  offset: number | null;
  order: number | null;
  width: number | null;
  height: number | null;
  frameRate: number | null;
  codec: string | null;
  thumbnailsPath: string | null;
  sampleRate: number | null;
  channels: number | null;
  format: string | null;
  waveformData: string | null;
  linkedClipId: string | null;
  locked: number | null;
  audioMuted: number | null;
  volume: number | null;
  speed: number | null;
  preservePitch: number | null;
  speedRampIn: number | null;
  speedRampOut: number | null;
  fadeIn: number | null;
  fadeOut: number | null;
  // Canvas position & size (percentage-based)
  canvasX: number | null;
  canvasY: number | null;
  canvasWidth: number | null;
  canvasHeight: number | null;
  // Orientation fixes and reverse playback
  flipH: number | null;    // 1 = mirror horizontally
  flipV: number | null;    // 1 = flip vertically
  rotation: number | null; // clockwise degrees: 0 | 90 | 180 | 270
  reverse: number | null;  // 1 = play video backwards (audio stays forward)
  // Chroma key (green screen)
  chromaKeyEnabled: number | null;
  chromaKeyColor: string | null;
  chromaKeySimilarity: number | null;
  chromaKeyBlend: number | null;
  // GPU shader effects (see lib/effects/registry.ts)
  chromaticAberration: number | null;      // 0..1 amount, 0/null = off
  chromaticAberrationAngle: number | null; // shift direction in degrees
  vhsEnabled: number | null;
  vhsGrain: number | null;     // 0..1
  vhsBleed: number | null;     // 0..1
  vhsTracking: number | null;  // 0..1
  crtEnabled: number | null;
  crtIntensity: number | null; // 0..1
  crtTint: number | null;      // 0..1 toward green phosphor
  // Extended effect set (see infographics/clipEffects.ts)
  ccEnabled: number | null;
  ccExposure: number | null;
  ccContrast: number | null;
  ccSaturation: number | null;
  ccTemperature: number | null;
  ccTint: number | null;
  ccVignette: number | null;
  lookPreset: string | null;
  lookStrength: number | null;
  regionEnabled: number | null;
  regionMode: string | null;
  regionX: number | null;
  regionY: number | null;
  regionWidth: number | null;
  regionHeight: number | null;
  regionAmount: number | null;
  glitchEnabled: number | null;
  glitchAmount: number | null;
  glitchBlocks: number | null;
  filmEnabled: number | null;
  filmSepia: number | null;
  filmScratches: number | null;
  filmFlicker: number | null;
  filmJitter: number | null;
  duotoneEnabled: number | null;
  duotoneShadow: string | null;
  duotoneHighlight: string | null;
  posterizeLevels: number | null;
  halftoneEnabled: number | null;
  halftoneSize: number | null;
  motionShake: number | null;
  motionShakeSpeed: number | null;
  motionPulse: number | null;
  motionPulseRate: number | null;
  letterboxRatio: number | null;
  compressionEnabled: number | null;
  compressionAmount: number | null;
  compressionBlockSize: number | null;
  /** Per-clip override of the track's backdrop look. Null = inherit. */
  backdropEffect?: string | null;
  backdropIntensity?: number | null;
  backdropColor?: string | null;
  /** Zoom-cut regions on this clip. Times are clip-output seconds (post-speed-ramp). */
  zooms?: ClipZoom[];
  /** Effect timing windows on this clip (clip-output seconds). */
  effectWindows?: EffectWindow[];
  /** User-placed hotspot annotations that drive derived zoom regions. */
  hotspots?: Hotspot[];
  createdAt: string;
  updatedAt: string;
}

/** When an effect applies within a clip (clip-output seconds) or a track (timeline seconds). */
export interface EffectWindow {
  id: string;
  clipId: string | null;
  trackId: string | null;
  effect: string;
  startTime: number;
  endTime: number;
  transitionIn: number | null;
  transitionOut: number | null;
  easing: string | null;
  createdAt: string;
  updatedAt?: string | null;
}

export interface ClipZoom {
  id: string;
  clipId: string;
  startTime: number;
  endTime: number;
  transitionIn: number | null;
  transitionOut: number | null;
  targetX: number | null;
  targetY: number | null;
  scale: number | null;
  easing: string | null;
  order: number | null;
  /** JSON array of hotspot IDs (string) - null = manually placed, not derived. */
  sourceHotspotIds: string | null;
  /** Tracked zoom: JSON ZoomTrack of the followed object (see infographics/zoom.ts). Null = fixed target. */
  trackPath?: string | null;
  /** Tracked zoom auto-size: keep the object at this % of the frame, with `scale` as the cap. */
  trackFill?: number | null;
  /** Tracked zoom camera smoothing, in seconds. */
  trackSmoothing?: number | null;
  /** Clip holding the AI-upscaled copy of this zoom, on a track above. */
  upscaledClipId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type HotspotKind = "click" | "typing" | "scroll" | "look";

export interface Hotspot {
  id: string;
  clipId: string;
  time: number;
  targetX: number;
  targetY: number;
  kind: HotspotKind;
  scale: number | null;
  preRoll: number | null;
  holdAfter: number | null;
  transitionIn: number | null;
  transitionOut: number | null;
  easing: string | null;
  enabled: number | null;
  label: string | null;
  order: number | null;
  createdAt: string;
  updatedAt: string;
}

// ── Reaction recording ──────────────────────────────────────────────────────
// A "reaction session" is one continuous webcam take during which the user plays
// a queue of source clips (e.g. the 🔎 Clip Review candidates) and comments
// between them. We capture WHEN each source played relative to the recording so
// the take can later be sliced into synced source/reaction clip pairs.

/** One playable source clip offered to the recorder, in review-track order. */
export interface ReactionSource {
  sourceClipId: string;   // the review-track clip being reacted to
  label: string;          // shown in the queue (quote / filename)
  filePath: string;       // for playback via api.mediaUrl
  trimStart: number;      // where in the source file playback should start
  trimEnd: number;        // where it should stop
  duration: number;       // trimEnd - trimStart (convenience)
  thumbnailUrl?: string;
}

/** A span within a source segment where the source was paused/frozen (PiP holds). */
export interface ReactionHold {
  recStart: number;
  recEnd: number;
}

/** A stretch of the take where one source clip was on screen. Gaps between
 *  segments are commentary (webcam full-frame, no source). */
export interface ReactionSegment {
  sourceClipId: string;
  sourceFilePath: string;
  sourceTrimStart: number; // source file time when it started playing
  sourceTrimEnd: number;   // source file time when it stopped
  recStart: number;        // record-relative seconds this source appeared
  recEnd: number;          // record-relative seconds it left the screen
  holds: ReactionHold[];   // frozen-source pauses within the segment
}

/** How the source clip and the webcam are arranged in the frame (chosen at record time). */
export type ReactionLayout = "overlay-fill" | "split-screen-top";

export interface ReactionSession {
  recordedDuration: number;
  segments: ReactionSegment[];
  layout?: ReactionLayout;
}

export interface Overlay {
  id: string;
  trackId: string;
  type: "text" | "shape" | "image";
  /**
   * Infographic component id (e.g. "text.basic", "callout.circle"). Back-
   * filled on server boot for legacy rows (server/lib/overlayMigration.ts).
   */
  component?: string | null;
  /** Bumped when a component's prop shape changes. */
  schemaVersion?: number | null;
  name: string;
  startTime: number;
  endTime: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  anchorX: number;
  anchorY: number;
  properties: Record<string, unknown> | string;
  enterAnimation: string;
  exitAnimation: string;
  enterDuration: number;
  exitDuration: number;
  keyframes: Keyframe[] | string;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface Keyframe {
  time: number;
  properties: Record<string, unknown>;
  easing?: "linear" | "easeIn" | "easeOut" | "easeInOut";
}

export interface SceneDescription {
  id: string;
  trackId: string;
  clipId: string;
  time: number;
  frameFilePath: string;
  description: string;
  tags: string[] | string;
  createdAt: string;
}

export interface Transcription {
  id: string;
  trackId: string;
  startTime: number;
  endTime: number;
  text: string;
  confidence: number | null;
  speaker: string | null;
  createdAt: string;
}

export interface Marker {
  id: string;
  projectId: string;
  time: number;
  name: string;
  color: string;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thinking?: string;
  toolCalls?: ToolCall[];
  segments?: MessageSegment[];
  attachments?: ChatAttachment[];
  timestamp?: string;
  createdAt?: string;
}

export interface MessageSegment {
  type: "text" | "thinking" | "tool_call" | "subagent";
  content?: string;
  toolCall?: ToolCall;
  subagent?: SubAgentActivity;
}

/**
 * A delegated sub-agent's live, nested transcript, shown inline as a collapsible
 * card. Live-only: the server never persists these (only the final summary is
 * saved as a normal tool_call), so this appears while a run streams/reattaches
 * but not after a full reload.
 */
export interface SubAgentActivity {
  delegateId: string;          // the delegate tool-call id this activity belongs to
  agent: string;               // "generation" | "analysis"
  status: "running" | "executed" | "rejected" | "cancelled";
  segments: MessageSegment[];  // nested child segments (text / thinking / tool_call)
  toolCount: number;
  summary?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
  result?: unknown;
  status: "pending" | "executed" | "rejected" | "cancelled";
  // True while pending when the execution drives an interruptible external job
  // (a ComfyUI generation) - the chip shows a cancel affordance. Live-only.
  cancellable?: boolean;
}

export interface ChatAttachment {
  url: string;
  name: string;
  type: string;
}

/** A prompt submitted while the agent was busy, waiting to be sent after the
 *  run completes (or steered into the running agent on request). */
export interface QueuedPrompt {
  id: string;
  content: string;
  attachments?: ChatAttachment[];
}

export interface PlanStep {
  id: string;
  label: string;
  status: "pending" | "in_progress" | "completed" | "skipped" | "failed";
  notes?: string;
}

export interface Plan {
  id: string;
  projectId: string;
  title: string;
  status: "draft" | "approved" | "executing" | "completed" | "cancelled";
  steps: PlanStep[];
  createdAt: string;
  updatedAt: string;
}

export interface ComfyWorkflowSummary {
  id: string;
  pluginId: string;
  name: string;
  description: string | null;
  workflowType: string;
  postfix: string | null;
  overrideBaseUrl: string | null;
  isDefault: number | null;
  enabled: boolean;
  /** none | draft | confirmed - drives the "unmapped"/"draft" badge in Settings. */
  mapStatus: string | null;
  trimEndFrames: number | null;
  /** The researched "when to use" line and prompting guide (the workflow's skill). */
  usageNotes?: string | null;
  promptGuide?: string | null;
  /** none | building | ready | error */
  skillStatus?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface McpServerInfo {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
  connected: boolean;
  /** Tools discovered from the connected server; null when disconnected. */
  tools: Array<{ name: string; description?: string }> | null;
  createdAt: string;
  updatedAt: string;
}

// --- External agent connections ---

export type ExternalAgentMode = "tools" | "agent" | "both";

export interface ExternalAgentConnection {
  id: string;
  name: string;
  /** Masked on list (ave_...abcd); the full token comes from the reveal call. */
  token: string;
  mode: ExternalAgentMode;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export interface ExternalAgentReveal {
  token: string;
  url: string;
  urls: string[];
  snippets: {
    urls: string[];
    claudeCode: string;
    claudeDesktop: string;
    cursor: string;
    genericHttp: string;
  };
}

export interface ExternalAgentsInfo {
  port: number;
  origin: string;
  lanEnabled: boolean;
  lanAddresses: string[];
}

// --- Workflow input mapping ---

export type FieldRequirement = "always" | "when_asked" | "never";

export interface WorkflowInputTarget {
  nodeId: string;
  input: string;
}

/** One numbered position in a variadic reference group (see server InputSlot). */
export interface WorkflowInputSlot {
  nodeId: string;
  input: string;
  consumerNodeId: string;
  consumerInput: string;
  /** Adapter between loader and group, when there is one (LoadVideo → GetVideoComponents). */
  linkNodeId?: string;
  linkOutput?: number;
}

export interface WorkflowInputField {
  key: string;
  label: string;
  role: string;
  targets: WorkflowInputTarget[];
  /** Ordered slots for a *_path_list field; absent for every other type. */
  slots?: WorkflowInputSlot[];
  /** Cap when the model accepts more positions than the export wired up. */
  maxSlots?: number;
  valueType: string;
  requirement: FieldRequirement;
  guidance: string;
  /** "seconds" | "frames" for duration/frames fields. */
  unit?: string;
  default?: unknown;
  min?: number;
  max?: number;
  enumValues?: string[];
}

export interface WorkflowInputMap {
  version: 1;
  fields: WorkflowInputField[];
  fps?: number;
  outputNodeId?: string | null;
  notes?: string;
}

export interface MapIssue {
  severity: "error" | "warning";
  fieldKey: string | null;
  message: string;
  suggestion?: string;
}

export interface MappingSessionState {
  sessionId: string;
  workflowId: string;
  workflowName: string;
  draft: WorkflowInputMap;
  summary: string;
  issues: MapIssue[];
  pendingQuestion: { question: string; options: string[] } | null;
  meta: { workflowType?: string; description?: string };
  resumed?: boolean;
  trigger?: string;
  transcript?: MappingTranscriptEntry[];
}

export type MappingTranscriptEntry =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "tool"; name: string; args: Record<string, unknown> };

export interface WorkflowDryRunResult {
  fieldsApplied: number;
  nodesChanged: number;
  diff: Array<{ node: string; input: string; before: unknown; after: unknown }>;
  fieldsThatWroteNothing: string[];
  validationIssues: MapIssue[];
}

export interface SelectedRegion {
  start: number;
  end: number;
}

export interface HistoryState {
  undoStack: Array<{ groupId: string; label: string; createdAt: string }>;
  redoStack: Array<{ groupId: string; label: string; createdAt: string }>;
  canUndo: boolean;
  canRedo: boolean;
}

export interface UndoRedoResult {
  success: boolean;
  label?: string;
  canUndo: boolean;
  canRedo: boolean;
}

export type StyleguideAssetRole =
  | "primary-logo"
  | "secondary-logo"
  | "wordmark"
  | "icon"
  | "accent-image"
  | "color-swatch"
  | "reference";

export interface StyleguideBrandAsset {
  id: string;
  styleguideId: string;
  filePath: string;
  fileName: string;
  mimeType: string | null;
  fileSize: number | null;
  role: StyleguideAssetRole | string;
  label: string | null;
  order: number | null;
  createdAt: string;
}

export interface StyleguideAnimation {
  id: string;
  styleguideId: string;
  componentHash: string;
  slug: string;
  name: string;
  description: string | null;
  brief: string;
  defaultDurationSeconds: number | null;
  previewPath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StyleguideAttachedProject {
  projectId: string;
  projectName: string;
  attachedAt: string;
}

export interface Styleguide {
  id: string;
  name: string;
  description: string | null;
  markdown: string;
  createdAt: string;
  updatedAt: string;
  /** Present on list responses only. */
  attachedProjectCount?: number;
  /** Present on detail responses only. */
  assets?: StyleguideBrandAsset[];
  animations?: StyleguideAnimation[];
  attachedProjects?: StyleguideAttachedProject[];
}

export interface AttachedStyleguideSummary {
  id: string;
  name: string;
  description: string | null;
  updatedAt: string;
  attachedAt: string;
}
