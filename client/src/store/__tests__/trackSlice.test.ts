import { describe, test, expect, mock, beforeEach } from "bun:test";

const apiMock = {
  listTracks: mock(async (_pid: string) => [] as any[]),
  uploadTrack: mock(async (_pid: string, _f: unknown) => ({ id: "new-track", type: "video" })),
  uploadClipToTrack: mock(async (_tid: string, _f: unknown) => ({ success: true, clipId: "c1" })),
  updateTrack: mock(async (_id: string, _data: unknown) => undefined),
  deleteTrack: mock(async (_id: string) => undefined),
  reorderTracks: mock(async (_pid: string, _ids: string[]) => undefined),
  moveClip: mock(async (_cid: string, _t: string) => ({ sourceTrackId: null })),
  updateClip: mock(async (_id: string, _data: unknown) => undefined),
  deleteClip: mock(async (_id: string) => undefined),
  splitClip: mock(async (..._a: unknown[]) => undefined),
  extractAudio: mock(async (_id: string) => undefined),
  freezeFrame: mock(async (..._a: unknown[]) => undefined),
  transcribeTrack: mock(async (_id: string) => undefined),
  listTranscriptions: mock(async (_id: string) => [] as any[]),
  createTransition: mock(async (..._a: unknown[]) => undefined),
  updateTransition: mock(async (..._a: unknown[]) => undefined),
  deleteTransition: mock(async (_id: string) => undefined),
  analyzeScenes: mock(async (_id: string) => undefined),
  listScenes: mock(async (_id: string) => [] as any[]),
};
mock.module("../../api/client", () => ({ api: apiMock }));

const { createTrackSlice } = await import("../trackSlice");
const { makeSliceStore } = await import("./storeHarness");

const fakeFile = (name: string, type = "") =>
  ({ name, type } as unknown as File);

beforeEach(() => {
  for (const fn of Object.values(apiMock)) (fn as any).mockClear?.();
  apiMock.listTracks.mockResolvedValue([] as any);
  apiMock.listTranscriptions.mockResolvedValue([] as any);
});

describe("trackSlice - local-only state", () => {
  test("dismissEmptyTrack clears pendingEmptyTrackId", () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    harness.set({ pendingEmptyTrackId: "t1" });
    harness.state().dismissEmptyTrack();
    expect(harness.state().pendingEmptyTrackId).toBeNull();
  });
});

describe("trackSlice - deleteTrack", () => {
  test("clears selection when the deleted track was selected", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
      selectedTrackId: "t1", selectedClipId: "c1",
    });
    await harness.state().deleteTrack("t1");
    expect(harness.state().selectedTrackId).toBeNull();
    expect(harness.state().selectedClipId).toBeNull();
    expect(apiMock.deleteTrack).toHaveBeenCalledWith("t1");
  });

  test("preserves selection when deleting a different track", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
      selectedTrackId: "t1", selectedClipId: "c1",
    });
    await harness.state().deleteTrack("t2");
    expect(harness.state().selectedTrackId).toBe("t1");
    expect(harness.state().selectedClipId).toBe("c1");
  });
});

describe("trackSlice - reorderTracks", () => {
  test("reorders local tracks immediately and forwards to api", async () => {
    const t1 = { id: "t1", name: "A" } as any;
    const t2 = { id: "t2", name: "B" } as any;
    const t3 = { id: "t3", name: "C" } as any;
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    harness.set({ tracks: [t1, t2, t3] });

    await harness.state().reorderTracks(["t3", "t1", "t2"]);
    expect(harness.state().tracks.map((t: any) => t.id)).toEqual(["t3", "t1", "t2"]);
    expect(apiMock.reorderTracks).toHaveBeenCalledWith("p1", ["t3", "t1", "t2"]);
  });

  test("ignores unknown track ids in the reorder list", async () => {
    const t1 = { id: "t1" } as any;
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    harness.set({ tracks: [t1] });
    await harness.state().reorderTracks(["t1", "ghost"]);
    expect(harness.state().tracks).toHaveLength(1);
  });

  test("no-ops when no project is loaded", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: null, refreshUndoState: () => {}, loadAssets: () => {},
    });
    await harness.state().reorderTracks(["t1"]);
    expect(apiMock.reorderTracks).not.toHaveBeenCalled();
  });
});

describe("trackSlice - uploadTrack", () => {
  test("appends to existing video track when extension matches", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    const existing = { id: "tv", type: "video", name: "Video", clips: [] } as any;
    harness.set({ tracks: [existing] });
    apiMock.listTracks.mockResolvedValue([existing] as any);

    const result = await harness.state().uploadTrack(fakeFile("clip.mp4"));
    expect(apiMock.uploadClipToTrack).toHaveBeenCalledWith("tv", expect.anything());
    expect(apiMock.uploadTrack).not.toHaveBeenCalled();
    expect(result).toBe(existing);
  });

  test("uses MIME type when extension is unknown", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    const existing = { id: "ta", type: "audio", clips: [] } as any;
    harness.set({ tracks: [existing] });
    apiMock.listTracks.mockResolvedValue([existing] as any);

    await harness.state().uploadTrack(fakeFile("recording", "audio/wav"));
    expect(apiMock.uploadClipToTrack).toHaveBeenCalledWith("ta", expect.anything());
  });

  test("routes an audio/webm mic recording to the audio track, not video", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    const video = { id: "tv", type: "video", clips: [] } as any;
    const audio = { id: "ta", type: "audio", clips: [] } as any;
    harness.set({ tracks: [video, audio] });
    apiMock.listTracks.mockResolvedValue([video, audio] as any);

    await harness.state().uploadTrack(fakeFile("audio-recording.webm", "audio/webm"));
    expect(apiMock.uploadClipToTrack).toHaveBeenCalledWith("ta", expect.anything());
  });

  test("creates a new track when no matching type exists", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    harness.set({ tracks: [] });

    await harness.state().uploadTrack(fakeFile("a.wav"));
    expect(apiMock.uploadTrack).toHaveBeenCalled();
    expect(apiMock.uploadClipToTrack).not.toHaveBeenCalled();
  });

  test("creates a new track when file type can't be classified", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    harness.set({ tracks: [] });

    await harness.state().uploadTrack(fakeFile("data.bin", "application/octet-stream"));
    expect(apiMock.uploadTrack).toHaveBeenCalled();
  });

  test("throws when no project is loaded", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: null, refreshUndoState: () => {}, loadAssets: () => {},
    });
    await expect(harness.state().uploadTrack(fakeFile("a.mp4"))).rejects.toThrow();
  });
});

describe("trackSlice - deleteClip", () => {
  test("sets pendingEmptyTrackId when last clip in a track is removed", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    const trackBefore = { id: "t1", clips: [{ id: "c1" }], overlays: [] } as any;
    const trackAfter = { id: "t1", clips: [], overlays: [] } as any;
    harness.set({ tracks: [trackBefore] });
    apiMock.listTracks.mockResolvedValue([trackAfter] as any);

    await harness.state().deleteClip("c1");
    expect(harness.state().pendingEmptyTrackId).toBe("t1");
  });

  test("does NOT set pendingEmptyTrackId when track still has overlays", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    const trackBefore = { id: "t1", clips: [{ id: "c1" }], overlays: [{ id: "o1" }] } as any;
    const trackAfter = { id: "t1", clips: [], overlays: [{ id: "o1" }] } as any;
    harness.set({ tracks: [trackBefore] });
    apiMock.listTracks.mockResolvedValue([trackAfter] as any);

    await harness.state().deleteClip("c1");
    expect(harness.state().pendingEmptyTrackId).toBeNull();
  });
});

describe("trackSlice - moveClipToTrack", () => {
  test("sets pendingEmptyTrackId when source track empties out", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    apiMock.moveClip.mockResolvedValueOnce({ sourceTrackId: "src" } as any);
    apiMock.listTracks.mockResolvedValue([
      { id: "src", clips: [], overlays: [] },
      { id: "dst", clips: [{ id: "c1" }], overlays: [] },
    ] as any);

    await harness.state().moveClipToTrack("c1", "dst");
    expect(harness.state().pendingEmptyTrackId).toBe("src");
  });

  test("does not set pendingEmptyTrackId when api returns no source track", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    apiMock.moveClip.mockResolvedValueOnce({ sourceTrackId: null } as any);

    await harness.state().moveClipToTrack("c1", "dst");
    expect(harness.state().pendingEmptyTrackId).toBeNull();
  });
});

describe("trackSlice - toggleClipLock", () => {
  test("flips locked 0 → 1", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    harness.set({ tracks: [{ id: "t1", clips: [{ id: "c1", locked: 0 }] }] as any });

    await harness.state().toggleClipLock("c1");
    expect(apiMock.updateClip).toHaveBeenCalledWith("c1", { locked: 1 });
  });

  test("flips locked 1 → 0", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    harness.set({ tracks: [{ id: "t1", clips: [{ id: "c1", locked: 1 }] }] as any });

    await harness.state().toggleClipLock("c1");
    expect(apiMock.updateClip).toHaveBeenCalledWith("c1", { locked: 0 });
  });

  test("no-ops on unknown clip id", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    harness.set({ tracks: [{ id: "t1", clips: [] }] as any });

    await harness.state().toggleClipLock("missing");
    expect(apiMock.updateClip).not.toHaveBeenCalled();
  });
});

describe("trackSlice - async loading flags", () => {
  test("transcribeTrack adds and removes the track id from transcribingTrackIds", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    let inFlight: string[] | null = null;
    apiMock.transcribeTrack.mockImplementationOnce(async (id: string) => {
      inFlight = [...harness.state().transcribingTrackIds];
      return undefined;
    });

    await harness.state().transcribeTrack("t1");
    expect(inFlight).toEqual(["t1"]);
    expect(harness.state().transcribingTrackIds).toEqual([]);
  });

  test("analyzeScenes pops the track id even when api throws", async () => {
    const harness = makeSliceStore(createTrackSlice, {
      project: { id: "p1" }, refreshUndoState: () => {}, loadAssets: () => {},
    });
    apiMock.analyzeScenes.mockImplementationOnce(async () => {
      throw new Error("fail");
    });
    await expect(harness.state().analyzeScenes("t1")).rejects.toThrow();
    expect(harness.state().analyzingSceneTrackIds).toEqual([]);
  });
});
