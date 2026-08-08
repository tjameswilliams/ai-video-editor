import { describe, test, expect } from "bun:test";
import { getSystemPrompt } from "../systemPrompt";

describe("getSystemPrompt", () => {
  test("returns base prompt with no context", () => {
    const prompt = getSystemPrompt({});
    expect(prompt).toContain("AI video editor assistant");
    expect(prompt).toContain("No tracks in project yet");
  });

  test("includes project name and resolution", () => {
    const prompt = getSystemPrompt({
      projectName: "My Movie",
      resolution: "1920x1080",
      frameRate: 24,
    });
    expect(prompt).toContain("My Movie");
    expect(prompt).toContain("1920x1080");
    expect(prompt).toContain("24fps");
  });

  test("includes track and clip info", () => {
    const prompt = getSystemPrompt({
      tracks: [{
        id: "t1",
        name: "Video Track",
        type: "video",
        clips: [{
          id: "c1",
          type: "video",
          offset: 0,
          duration: 10,
          trimStart: 0,
          trimEnd: 10,
          fileName: "intro.mp4",
        }],
      }],
    });
    expect(prompt).toContain("Video Track");
    expect(prompt).toContain("intro.mp4");
    expect(prompt).toContain("10.0s effective");
  });

  test("includes selected clip details", () => {
    const prompt = getSystemPrompt({
      tracks: [{ id: "t1", name: "V1", type: "video" }],
      selectedTrackId: "t1",
      selectedClipId: "c1",
      selectedClipDetails: {
        id: "c1",
        trackId: "t1",
        type: "video",
        fileName: "clip.mp4",
        filePath: "uploads/clip.mp4",
        offset: 5,
        duration: 20,
        trimStart: 2,
        trimEnd: 18,
        width: 1920,
        height: 1080,
        codec: "h264",
        frameRate: 30,
      },
    });
    expect(prompt).toContain("CURRENTLY SELECTED");
    expect(prompt).toContain("clip.mp4");
    expect(prompt).toContain("1920x1080");
    expect(prompt).toContain("h264");
  });

  test("includes selected overlay details", () => {
    const prompt = getSystemPrompt({
      selectedOverlayId: "o1",
      selectedOverlayDetails: {
        id: "o1",
        type: "text",
        name: "Title",
        startTime: 0,
        endTime: 5,
        x: 50,
        y: 50,
        width: 80,
        height: 10,
        opacity: 0.8,
        rotation: 0,
        properties: { text: "Hello World" },
        enterAnimation: "fadeIn",
        exitAnimation: "none",
      },
    });
    expect(prompt).toContain('Overlay: "Title"');
    expect(prompt).toContain("Hello World");
    expect(prompt).toContain("fadeIn");
    expect(prompt).toContain("opacity: 0.8");
  });

  test("includes transcription and scene description flags", () => {
    const prompt = getSystemPrompt({
      hasTranscriptions: true,
      hasSceneDescriptions: true,
    });
    expect(prompt).toContain("TRANSCRIPTIONS: Available");
    expect(prompt).toContain("SCENE DESCRIPTIONS: Available");
  });

  test("includes recent assets", () => {
    const prompt = getSystemPrompt({
      recentAssets: [
        { id: "a1", type: "image", prompt: "sunset over mountains", description: null, createdAt: "2024-01-01", onTimeline: false },
        { id: "a2", type: "video", prompt: "walking in park", description: null, createdAt: "2024-01-02", onTimeline: true },
      ],
    });
    expect(prompt).toContain("RECENT PROJECT ASSETS");
    expect(prompt).toContain("a1: image");
    expect(prompt).toContain("sunset over mountains");
    expect(prompt).toContain("on timeline");
  });

  test("tells the agent an image description is vision output, and to check before claiming blindness", () => {
    // The reported failure: with a project's attached reference images out of
    // reach, the agent announced "I can't see them" and asked the user to
    // describe images they had already sent.
    const prompt = getSystemPrompt({
      recentAssets: [
        { id: "a1", type: "image", prompt: null, description: "A woman in a dark-green coat.", createdAt: "2024-01-01", onTimeline: false },
      ],
    });
    expect(prompt).toContain("VISION-MODEL ANALYSIS");
    expect(prompt).toContain("do NOT tell the user you cannot see their images");
    expect(prompt).toContain("view_image");
    // The escalation order is the useful part — it must name a next step.
    expect(prompt).toContain("get_asset_info");
    expect(prompt).not.toContain("user-authored notes");
  });

  test("truncates long asset prompts", () => {
    const longPrompt = "a".repeat(100);
    const prompt = getSystemPrompt({
      recentAssets: [
        { id: "a1", type: "image", prompt: longPrompt, description: null, createdAt: "2024-01-01", onTimeline: false },
      ],
    });
    expect(prompt).toContain("...");
  });

  test("includes selected asset details", () => {
    const prompt = getSystemPrompt({
      selectedAssetId: "a1",
      selectedAssetDetails: {
        id: "a1",
        type: "image",
        filePath: "test.png",
        prompt: "cyberpunk city",
        negativePrompt: "blurry",
        seed: 42,
        workflowName: "SDXL",
        generationTool: "generate_image",
        generationParams: { width: 1024 },
      },
    });
    expect(prompt).toContain("SELECTED ASSET");
    expect(prompt).toContain("cyberpunk city");
    expect(prompt).toContain("Seed: 42");
    expect(prompt).toContain("SDXL");
    expect(prompt).toContain("regeneration");
  });

  test("includes available workflows", () => {
    const prompt = getSystemPrompt({
      availableWorkflows: [
        { id: "w1", name: "SDXL T2I", type: "t2i", isDefault: true },
        { id: "w2", name: "LTX I2V", type: "i2v", isDefault: false },
      ],
    });
    expect(prompt).toContain("AVAILABLE GENERATION WORKFLOWS");
    expect(prompt).toContain("SDXL T2I");
    expect(prompt).toContain("default");
    expect(prompt).toContain("workflow_id");
  });

  test("includes active plan in draft", () => {
    const prompt = getSystemPrompt({
      activePlan: {
        id: "p1",
        title: "Edit Montage",
        status: "draft",
        steps: [
          { id: "s1", label: "Trim clips", status: "pending" },
          { id: "s2", label: "Add music", status: "pending" },
        ],
      },
    });
    expect(prompt).toContain("ACTIVE PLAN");
    expect(prompt).toContain("Edit Montage");
    expect(prompt).toContain("DRAFT");
    expect(prompt).toContain("Trim clips");
    expect(prompt).toContain("Do NOT execute editing");
  });

  test("includes active plan in executing", () => {
    const prompt = getSystemPrompt({
      activePlan: {
        id: "p1",
        title: "Edit",
        status: "executing",
        steps: [
          { id: "s1", label: "Step 1", status: "completed" },
          { id: "s2", label: "Step 2", status: "in_progress", notes: "Working on it" },
        ],
      },
    });
    expect(prompt).toContain("EXECUTING");
    expect(prompt).toContain("[x] Step 1");
    expect(prompt).toContain("[>] Step 2");
    expect(prompt).toContain("Working on it");
  });

  test("includes asset library in capabilities", () => {
    const prompt = getSystemPrompt({});
    expect(prompt).toContain("Asset library");
    expect(prompt).toContain("list_assets");
    expect(prompt).toContain("search_assets_semantic");
  });
});
