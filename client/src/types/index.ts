export interface Project {
  id: string;
  name: string;
  description: string;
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
  clips: Clip[];
  overlays?: Overlay[];
  transitions?: Transition[];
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
  createdAt: string;
  updatedAt: string;
}

export interface Overlay {
  id: string;
  trackId: string;
  type: "text" | "shape" | "image";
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
  type: "text" | "thinking" | "tool_call";
  content?: string;
  toolCall?: ToolCall;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
  result?: unknown;
  status: "pending" | "executed" | "rejected";
}

export interface ChatAttachment {
  url: string;
  name: string;
  type: string;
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
