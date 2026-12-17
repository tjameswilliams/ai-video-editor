import { describe, test, expect } from "bun:test";
import {
  resolveTargetResolution,
  needsDownscale,
  downscaleBoxFor,
  buildDownscaleQuestion,
  DOWNSCALE_AREA_RATIO,
} from "../videoResolutionGate";
import type { WorkflowInputMap, InputField } from "../workflowInputMap";

function field(partial: Partial<InputField> & { key: string; role: InputField["role"] }): InputField {
  return {
    label: partial.key,
    targets: [],
    valueType: "integer",
    requirement: "when_asked",
    guidance: "",
    ...partial,
  } as InputField;
}

function mapWith(fields: InputField[]): WorkflowInputMap {
  return { version: 1, fields };
}

// A minimal graph whose only resolution lives on a node with width+height inputs.
const GRAPH_JSON = JSON.stringify({
  "5": { class_type: "SomeVideoNode", inputs: { width: 960, height: 540 } },
});

describe("resolveTargetResolution", () => {
  test("agent-supplied params win over everything", () => {
    const map = mapWith([
      field({ key: "width", role: "width", default: 1280 }),
      field({ key: "height", role: "height", default: 720 }),
    ]);
    expect(resolveTargetResolution({
      map, workflowJson: GRAPH_JSON, paramWidth: 640, paramHeight: 360,
    })).toEqual({ width: 640, height: 360 });
  });

  test("workflow_inputs value beats the map default", () => {
    const map = mapWith([
      field({ key: "vid_w", role: "width", default: 1280 }),
      field({ key: "vid_h", role: "height", default: 720 }),
    ]);
    expect(resolveTargetResolution({
      map, workflowJson: GRAPH_JSON,
      workflowInputs: { vid_w: 1024, vid_h: 576 },
    })).toEqual({ width: 1024, height: 576 });
  });

  test("map defaults are used when nothing was supplied", () => {
    const map = mapWith([
      field({ key: "width", role: "width", default: 1280 }),
      field({ key: "height", role: "height", default: 720 }),
    ]);
    expect(resolveTargetResolution({ map, workflowJson: GRAPH_JSON }))
      .toEqual({ width: 1280, height: 720 });
  });

  test("a map field without a default reads the baked-in node value", () => {
    const map = mapWith([
      field({ key: "width", role: "width", targets: [{ nodeId: "5", input: "width" }] }),
      field({ key: "height", role: "height", targets: [{ nodeId: "5", input: "height" }] }),
    ]);
    expect(resolveTargetResolution({ map, workflowJson: GRAPH_JSON }))
      .toEqual({ width: 960, height: 540 });
  });

  test("no map falls back to graph analysis", () => {
    expect(resolveTargetResolution({ map: null, workflowJson: GRAPH_JSON }))
      .toEqual({ width: 960, height: 540 });
  });

  test("returns null when the resolution cannot be determined", () => {
    const bare = JSON.stringify({ "1": { class_type: "LoadVideo", inputs: { file: "a.mp4" } } });
    expect(resolveTargetResolution({ map: null, workflowJson: bare })).toBeNull();
    expect(resolveTargetResolution({ map: null, workflowJson: null })).toBeNull();
    expect(resolveTargetResolution({ map: null, workflowJson: "not json" })).toBeNull();
  });
});

describe("needsDownscale", () => {
  const target = { width: 1280, height: 720 };

  test("matching resolution passes", () => {
    expect(needsDownscale({ width: 1280, height: 720 }, target)).toBe(false);
  });

  test("slightly larger passes (below the area ratio)", () => {
    // 1440x810 is ~1.27x the target area.
    expect(needsDownscale({ width: 1440, height: 810 }, target)).toBe(false);
  });

  test("1080p into a 720p workflow asks (2.25x area)", () => {
    expect(needsDownscale({ width: 1920, height: 1080 }, target)).toBe(true);
  });

  test("4K asks", () => {
    expect(needsDownscale({ width: 3840, height: 2160 }, target)).toBe(true);
  });

  test("portrait phone footage compares by area, not orientation", () => {
    expect(needsDownscale({ width: 1080, height: 1920 }, target)).toBe(true);
  });

  test("the threshold is the exported constant", () => {
    const areaAtThreshold = DOWNSCALE_AREA_RATIO * target.width * target.height;
    const w = Math.round(Math.sqrt(areaAtThreshold * (16 / 9)));
    const h = Math.round(w * (9 / 16));
    expect(needsDownscale({ width: w + 8, height: h + 8 }, target)).toBe(true);
  });
});

describe("downscaleBoxFor", () => {
  const target = { width: 1280, height: 720 };

  test("landscape source keeps the target orientation", () => {
    expect(downscaleBoxFor({ width: 3840, height: 2160 }, target))
      .toEqual({ width: 1280, height: 720 });
  });

  test("portrait source gets the target dimensions swapped", () => {
    expect(downscaleBoxFor({ width: 1080, height: 1920 }, target))
      .toEqual({ width: 720, height: 1280 });
  });
});

describe("buildDownscaleQuestion", () => {
  test("names the file, both resolutions, and the retry parameter", () => {
    const msg = buildDownscaleQuestion(
      [{ path: "/uploads/holiday_4k.mp4", width: 3840, height: 2160 }],
      { width: 1280, height: 720 },
      "H3 Ref2VA",
    );
    expect(msg).toContain("holiday_4k.mp4");
    expect(msg).toContain("3840x2160");
    expect(msg).toContain("1280x720");
    expect(msg).toContain("H3 Ref2VA");
    expect(msg).toContain("ASK THE USER");
    expect(msg).toContain("downscale_source: true");
    expect(msg).toContain("downscale_source: false");
  });
});
