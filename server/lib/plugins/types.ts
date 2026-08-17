export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  type: "video-generator" | "image-generator" | "audio-generator" | "tts-generator";
  description: string;
}

export interface VideoGenerationParams {
  prompt: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  /** Length in FRAMES. */
  frames?: number;
  /** Length in SECONDS - converted to frames when the workflow's map wants frames. */
  durationSeconds?: number;
  /**
   * Prefer a workflow whose model emits its own synchronized audio track
   * (t2va/i2va). Ignored when sourceAudio is supplied - that's an ia2v request.
   */
  withAudio?: boolean;
  fps?: number;
  startFrame?: string;
  endFrame?: string;
  sourceAudio?: string;
  audioDuration?: number;
  /**
   * Ordered reference sets for a reference-to-video (r2v) workflow. Supplying
   * any reference image routes to r2v. Order is meaningful - the model
   * addresses them as <Picture 1>, <Audio 1> from the prompt - and slots left
   * unfilled are pruned out of the graph rather than kept at export defaults.
   */
  referenceImages?: string[];
  referenceAudio?: string[];
  /**
   * Ordered video references (<Video 1>…) for r2v. A video reference is a
   * whole-video relationship whose job is declared by `task`: the edit source
   * (the whole clip being modified), a continuation anchor (a tail slice of
   * the previous shot), or a plain motion/camera reference.
   */
  referenceVideos?: string[];
  /**
   * Which r2v task this generation is. "edit" and "continue" require a video
   * in referenceVideos (validated by the plugin); any task routes the call to
   * the r2v workflow. Absent means infer from the supplied references.
   */
  task?: "assemble" | "edit" | "continue";
  /**
   * The user's answer to the oversized-source question. Undefined means not yet
   * asked: when a reference/source video is much larger than the workflow's
   * render resolution the plugin refuses and tells the agent to ask the user.
   * true = downscale oversized videos to the workflow resolution before upload;
   * false = send them at native resolution anyway.
   */
  downscaleSource?: boolean;
  seed?: number;
  workflowId?: string;
  cfg?: number;
  /**
   * Values for the workflow's declared input-map fields, keyed by field key.
   * Passed through untouched to prepareWorkflow, which validates them against
   * the map and rejects the call if a field marked "always" is absent.
   */
  workflowInputs?: Record<string, unknown>;
}

export interface ImageGenerationParams {
  prompt: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  seed?: number;
  inputImage?: string;
  workflowId?: string;
  cfg?: number;
  /**
   * Values for the workflow's declared input-map fields, keyed by field key.
   * Passed through untouched to prepareWorkflow, which validates them against
   * the map and rejects the call if a field marked "always" is absent.
   */
  workflowInputs?: Record<string, unknown>;
}

export interface AudioGenerationParams {
  prompt: string;
  tags?: string;
  lyrics?: string;
  duration?: number;
  sampleRate?: number;
  seed?: number;
  workflowId?: string;
  /**
   * Values for the workflow's declared input-map fields, keyed by field key.
   * Passed through untouched to prepareWorkflow, which validates them against
   * the map and rejects the call if a field marked "always" is absent.
   */
  workflowInputs?: Record<string, unknown>;
}

export interface GenerationResult {
  success: boolean;
  filePath?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface ConfigSchema {
  properties: Record<string, {
    type: "string" | "number" | "boolean";
    description: string;
    default?: unknown;
    required?: boolean;
  }>;
}

export interface VideoGeneratorPlugin {
  manifest: PluginManifest;
  initialize(config: Record<string, unknown>): Promise<void>;
  generateVideo(params: VideoGenerationParams): Promise<GenerationResult>;
  getConfigSchema(): ConfigSchema;
  healthCheck(): Promise<boolean>;
}

export interface ImageGeneratorPlugin {
  manifest: PluginManifest;
  initialize(config: Record<string, unknown>): Promise<void>;
  generateImage(params: ImageGenerationParams): Promise<GenerationResult>;
  getConfigSchema(): ConfigSchema;
  healthCheck(): Promise<boolean>;
}

export interface AudioGeneratorPlugin {
  manifest: PluginManifest;
  initialize(config: Record<string, unknown>): Promise<void>;
  generateAudio(params: AudioGenerationParams): Promise<GenerationResult>;
  getConfigSchema(): ConfigSchema;
  healthCheck(): Promise<boolean>;
}

export interface TTSGenerationParams {
  text: string;
  voiceFile?: string;
  seed?: number;
  workflowId?: string;
  /**
   * Values for the workflow's declared input-map fields, keyed by field key.
   * Passed through untouched to prepareWorkflow, which validates them against
   * the map and rejects the call if a field marked "always" is absent.
   */
  workflowInputs?: Record<string, unknown>;
}

export interface TTSGeneratorPlugin {
  manifest: PluginManifest;
  initialize(config: Record<string, unknown>): Promise<void>;
  generateTTS(params: TTSGenerationParams): Promise<GenerationResult>;
  getConfigSchema(): ConfigSchema;
  healthCheck(): Promise<boolean>;
}
