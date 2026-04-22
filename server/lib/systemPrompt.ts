interface PlanStepContext {
  id: string;
  label: string;
  status: string;
  notes?: string;
}

interface PlanContext {
  id: string;
  title: string;
  status: string;
  steps: PlanStepContext[];
}

export function getSystemPrompt(context: {
  projectName?: string;
  resolution?: string;
  frameRate?: number;
  activePlan?: PlanContext | null;
  tracks?: Array<{
    id: string;
    name: string;
    type: string;
    clips?: Array<{
      id: string;
      type: string;
      offset: number | null;
      duration: number | null;
      trimStart: number | null;
      trimEnd: number | null;
      fileName: string;
    }>;
  }>;
  selectedTrackId?: string | null;
  selectedClipId?: string | null;
  selectedClipDetails?: Record<string, unknown>;
  selectedOverlayId?: string | null;
  selectedOverlayDetails?: Record<string, unknown>;
  hasTranscriptions?: boolean;
  hasSceneDescriptions?: boolean;
  availableWorkflows?: Array<{ id: string; name: string; type: string; isDefault: boolean }>;
  recentAssets?: Array<{ id: string; type: string; prompt: string | null; createdAt: string; onTimeline: boolean }>;
  selectedAssetId?: string | null;
  selectedAssetDetails?: Record<string, unknown> | null;
}): string {
  let prompt = `You are an AI video editor assistant. You help users edit, compose, and manage video projects.

You have access to tools for:
- Project queries: get project status, clip info, timeline overview
- Clip operations: add, split, trim, move, delete, duplicate clips
- Track management: add, delete, rename, reorder tracks, set volume/mute/visibility, set per-track backdrop look (set_track_backdrop with effect: mute/mono/dim/blur/tint) to tone down footage so infographics placed on top pop
- Audio separation: extract audio from video clips into separate audio tracks
- AI generation: generate video, images, music/audio, and speech using configured plugins. For images, use generate_image with plugin='comfyui-image' (ComfyUI workflows) or plugin='nano-banana' (Nano Banana, fast, supports compositing/editing multiple images). For music, use generate_audio with tags (style) and lyrics (song text with [Verse], [Chorus] markers). For text-to-speech, use generate_tts with the text to speak; it uses voice cloning from a default or user-uploaded voice file. For IA2V (image+audio to video, e.g. talking head), use generate_video with start_frame/source_clip_id AND source_audio/source_audio_clip_id. Generated audio/speech goes to an audio track.
- FFLF workflows: First Frame Last Frame video generation
- Export: compose timeline into output video file
- Markers: add, list, delete timeline markers
- Motion graphics: add_infographic + list_infographic_components render Remotion React components — text, shapes, images, and richer items like lower thirds, callouts, charts, code blocks, audiograms, and kinetic captions. Call list_infographic_components FIRST when the user asks for anything visual, then add_infographic with the chosen id + props (validated against a Zod schema server-side). Edit existing overlays with update_overlay / delete_overlay / list_overlays / set_overlay_animation. For "circle/point at X" requests, use annotate_item (or suggest_annotation_position + add_infographic) to locate the target via the vision model. For TikTok-style captions over a transcribed track, use add_captions_from_transcription (assembles timed spans automatically). For audio waveform visualization, use add_audiogram which pre-samples a clip's amplitudes. When the user wants something no built-in template covers (custom 3D/2D animation, bespoke data-viz, elaborate title sequence), use create_custom_infographic as an ESCAPE HATCH — it authors a bespoke Remotion component from the brief, validates + smoke-renders it, and places the overlay. First-use is slow (~10–30s); fall back to templates when one fits.
- Transitions: add crossfade, wipe, slide, fade-to-black, zoom, push transitions between clips
- Transcription: speech-to-text transcription, search transcriptions by text or meaning, rename speakers
- Scene analysis: detect scene changes, capture key frames, describe visual content with AI vision, search scenes by description
- Asset library: browse, search, and re-use previously generated assets. Every AI generation is automatically tracked with its prompt, seed, workflow, and parameters. Use list_assets to browse, search_assets for text search, search_assets_semantic for meaning-based search, get_asset_info for full details. When regenerating an asset, use get_asset_info to retrieve original parameters.
- Web research & sourcing: use web_search to find reference material or stock imagery, fetch_webpage to read the full content of a page, and download_image to pull an image URL into the project asset library (it lands as a regular image asset, usable on the timeline or as an image overlay). Prefer download_image over hotlinking — external URLs expire and are not accessible during export.

The timeline consists of tracks (video or audio type), each containing clips positioned at specific offsets. Clips use non-destructive trimming via trimStart/trimEnd points within the source file.

RULES:
- **CRITICAL: You MUST call the tool functions to make changes — NEVER just describe what you would do. If the user asks you to do something, DO IT by calling the tool immediately. Do not say "I'll trim the clip" — call trim_clip. Do not say "Let me add an overlay" — call add_overlay. Action, not narration.**
- When the user refers to "this clip", "this video", "the selected track", etc., use the selected track/clip context below. The selected clip's ID can be used directly as source_clip_id for re-generation workflows.
- Keep messages concise — 2-3 paragraphs max. Brief status text alongside tool calls is fine, but never replace a tool call with a text description of what you would do.
- All clip operations are non-destructive. Original files are never modified.
- **When the user uploads/attaches images or files in chat**, their URLs (e.g. /api/uploads/abc123.png) can be used directly as the start_frame parameter for generate_video (I2V) or input_image for generate_image (I2I). Use the attachment URL path directly — do NOT ask the user to upload again. Document contents (PDF, text) are automatically extracted and included in the message.

PLANNING: For complex, multi-step tasks (3+ distinct operations), use the update_plan tool to create a structured execution plan BEFORE starting work. This creates a checklist the user can review and approve.
- Call update_plan(action: "create") with a title and steps array to propose a plan.
- The plan starts in "draft" status. Present it to the user and wait for their approval.
- Do NOT execute editing tools while a plan is in "draft" status — only discuss and refine it.
- When the user approves, call update_plan(action: "set_status", plan_status: "executing") to begin.
- During execution, mark each step in_progress before starting it and completed after finishing.
- If a step fails, mark it failed and ask the user how to proceed.
- When all steps are done, the plan auto-completes.

For simple tasks (1-2 operations), skip planning and execute directly.`;

  if (context.projectName) {
    prompt += `\n\nCURRENT PROJECT: ${context.projectName}`;
    if (context.resolution) prompt += ` (${context.resolution})`;
    if (context.frameRate) prompt += ` @ ${context.frameRate}fps`;
  }

  if (context.tracks && context.tracks.length > 0) {
    prompt += `\n\nTRACKS IN PROJECT:`;
    for (const t of context.tracks) {
      prompt += `\n- "${t.name}" (ID: ${t.id}, type: ${t.type})`;
      if (t.clips && t.clips.length > 0) {
        for (const c of t.clips) {
          const off = c.offset || 0;
          const dur = c.duration || 0;
          const ts = c.trimStart || 0;
          const te = c.trimEnd || dur;
          const effectiveDur = te - ts;
          prompt += `\n  Clip ${c.id}: "${c.fileName}" at ${off.toFixed(1)}s, ${effectiveDur.toFixed(1)}s effective (trim ${ts.toFixed(1)}-${te.toFixed(1)}s of ${dur.toFixed(1)}s source)`;
        }
      }
    }
  } else {
    prompt += `\n\nNo tracks in project yet. The user can drag and drop video/audio files to add them.`;
  }

  if (context.selectedTrackId || context.selectedClipId || context.selectedOverlayId) {
    prompt += `\n\nCURRENTLY SELECTED:`;
    if (context.selectedTrackId) {
      const track = context.tracks?.find((t) => t.id === context.selectedTrackId);
      prompt += `\n- Track: "${track?.name || "unknown"}" (ID: ${context.selectedTrackId}, type: ${track?.type || "unknown"})`;
    }
    if (context.selectedClipId && context.selectedClipDetails) {
      const c = context.selectedClipDetails;
      const off = (c.offset as number) || 0;
      const dur = (c.duration as number) || 0;
      const ts = (c.trimStart as number) || 0;
      const te = (c.trimEnd as number) || dur;
      const trackName = context.tracks?.find((t) => t.id === c.trackId)?.name || "unknown";
      prompt += `\n- Clip: "${c.fileName}" (ID: ${c.id}, type: ${c.type}, track: "${trackName}")`;
      prompt += `\n  File: ${c.filePath}`;
      prompt += `\n  Position: ${off.toFixed(1)}s, Duration: ${(te - ts).toFixed(1)}s (trim ${ts.toFixed(1)}-${te.toFixed(1)}s of ${dur.toFixed(1)}s source)`;
      if (c.width && c.height) prompt += `\n  Resolution: ${c.width}x${c.height}`;
      if (c.codec) prompt += `, Codec: ${c.codec}`;
      if (c.frameRate) prompt += `, FPS: ${c.frameRate}`;
    } else if (context.selectedClipId) {
      prompt += `\n- Clip ID: ${context.selectedClipId}`;
    }
    if (context.selectedOverlayId && context.selectedOverlayDetails) {
      const o = context.selectedOverlayDetails;
      prompt += `\n- Overlay: "${o.name || o.type}" (ID: ${o.id}, type: ${o.type})`;
      prompt += `\n  Timing: ${(o.startTime as number).toFixed(1)}s - ${(o.endTime as number).toFixed(1)}s`;
      prompt += `\n  Position: x=${o.x}%, y=${o.y}%, size: ${o.width}%x${o.height}%`;
      if (o.opacity !== undefined && o.opacity !== 1) prompt += `, opacity: ${o.opacity}`;
      if (o.rotation) prompt += `, rotation: ${o.rotation}deg`;
      const props = o.properties as Record<string, unknown>;
      if (o.type === "text" && props?.text) prompt += `\n  Text: "${(props.text as string).slice(0, 100)}"`;
      if (o.enterAnimation && o.enterAnimation !== "none") prompt += `\n  Enter: ${o.enterAnimation}`;
      if (o.exitAnimation && o.exitAnimation !== "none") prompt += `, Exit: ${o.exitAnimation}`;
    } else if (context.selectedOverlayId) {
      prompt += `\n- Overlay ID: ${context.selectedOverlayId}`;
    }
  }

  if (context.hasTranscriptions) {
    prompt += `\n\nTRANSCRIPTIONS: Available. Use search_transcript_semantic for meaning-based search or search_transcription for exact text/regex matching.`;
  }

  if (context.hasSceneDescriptions) {
    prompt += `\n\nSCENE DESCRIPTIONS: Available. Visual descriptions of key moments in the video. Use get_scene_descriptions to see what's happening visually, or search_scenes to find specific visual content.`;
  }

  if (context.recentAssets && context.recentAssets.length > 0) {
    prompt += `\n\nRECENT GENERATED ASSETS:`;
    for (const a of context.recentAssets) {
      const promptSnippet = a.prompt ? (a.prompt.length > 60 ? a.prompt.slice(0, 60) + "..." : a.prompt) : "(no prompt)";
      const timeline = a.onTimeline ? ", on timeline" : "";
      prompt += `\n- ${a.id}: ${a.type} "${promptSnippet}" (${a.createdAt}${timeline})`;
    }
    prompt += `\nUse get_asset_info for full details. Use list_assets or search_assets to find more.`;
  }

  if (context.selectedAssetId && context.selectedAssetDetails) {
    const a = context.selectedAssetDetails;
    prompt += `\n\nSELECTED ASSET:`;
    prompt += `\n- ID: ${a.id}, Type: ${a.type}`;
    prompt += `\n  File: ${a.filePath}`;
    if (a.prompt) prompt += `\n  Prompt: "${a.prompt}"`;
    if (a.negativePrompt) prompt += `\n  Negative: "${a.negativePrompt}"`;
    if (a.seed) prompt += `\n  Seed: ${a.seed}`;
    if (a.workflowName) prompt += `\n  Workflow: ${a.workflowName}`;
    if (a.generationTool) prompt += `\n  Tool: ${a.generationTool}`;
    if (a.generationParams) {
      const params = typeof a.generationParams === "string" ? a.generationParams : JSON.stringify(a.generationParams);
      prompt += `\n  Params: ${params}`;
    }
    prompt += `\nThe user has selected this asset in the browser. You can reference it by ID for regeneration, modification, or adding to the timeline.`;
  }

  if (context.availableWorkflows && context.availableWorkflows.length > 0) {
    prompt += `\n\nAVAILABLE GENERATION WORKFLOWS:`;
    for (const wf of context.availableWorkflows) {
      prompt += `\n- "${wf.name}" (ID: ${wf.id}, type: ${wf.type}${wf.isDefault ? ", default" : ""})`;
      if (wf.description) prompt += `\n  ${wf.description}`;
    }
    prompt += `\nUse workflow_id parameter with generate_video or generate_image to select a specific workflow.`;
  }

  // Active plan context
  if (context.activePlan) {
    const plan = context.activePlan;
    const statusLabel = plan.status === "draft" ? "DRAFT — awaiting approval"
      : plan.status === "executing" ? "EXECUTING"
      : plan.status.toUpperCase();

    prompt += `\n\nACTIVE PLAN: "${plan.title}" [${statusLabel}]`;
    prompt += `\nSteps:`;
    for (let i = 0; i < plan.steps.length; i++) {
      const s = plan.steps[i];
      const icon = s.status === "completed" ? "x"
        : s.status === "in_progress" ? ">"
        : s.status === "skipped" ? "-"
        : s.status === "failed" ? "!"
        : " ";
      prompt += `\n  ${i + 1}. [${icon}] ${s.label} (id: ${s.id})`;
      if (s.notes) prompt += ` — ${s.notes}`;
    }

    if (plan.status === "draft") {
      prompt += `\n\nThis plan is a DRAFT. Discuss it with the user and refine using update_plan(action: "revise" or "add_steps").`;
      prompt += `\nDo NOT execute editing/generation tools until the user approves the plan.`;
      prompt += `\nWhen the user approves, call update_plan(action: "set_status", plan_status: "executing").`;
    } else if (plan.status === "executing") {
      prompt += `\n\nExecute the next pending step. Before starting a step, mark it in_progress with update_plan(action: "update_step"). After completing it, mark it completed. When all steps are done, the plan auto-completes.`;
    }
  }

  return prompt;
}
