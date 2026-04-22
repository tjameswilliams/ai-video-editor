import { describe, test, expect, mock, beforeEach } from "bun:test";

const apiMock = {
  createOverlay: mock(async (_pid: string, _data: unknown) => ({ id: "new-overlay" })),
  updateOverlay: mock(async (_id: string, _data: unknown) => undefined),
  deleteOverlay: mock(async (_id: string) => undefined),
};
mock.module("../../api/client", () => ({ api: apiMock }));

const { createOverlaySlice } = await import("../overlaySlice");
const { makeSliceStore } = await import("./storeHarness");

beforeEach(() => {
  apiMock.createOverlay.mockClear();
  apiMock.updateOverlay.mockClear();
  apiMock.deleteOverlay.mockClear();
});

describe("overlaySlice", () => {
  test("selectOverlay sets and clears the id", () => {
    const { state } = makeSliceStore(createOverlaySlice);
    state().selectOverlay("o1");
    expect(state().selectedOverlayId).toBe("o1");
    state().selectOverlay(null);
    expect(state().selectedOverlayId).toBeNull();
  });

  test("createOverlay throws when no project is loaded", async () => {
    const { state } = makeSliceStore(createOverlaySlice, {
      project: null,
      tracks: [],
      loadTracks: async () => {},
    });
    await expect(state().createOverlay({})).rejects.toThrow("No project selected");
    expect(apiMock.createOverlay).not.toHaveBeenCalled();
  });

  test("createOverlay calls api with project id and triggers loadTracks", async () => {
    let loaded = 0;
    const { state } = makeSliceStore(createOverlaySlice, {
      project: { id: "p1" },
      tracks: [],
      loadTracks: async () => { loaded++; },
    });
    const out = await state().createOverlay({ type: "text" });
    expect(out).toEqual({ id: "new-overlay" });
    expect(apiMock.createOverlay).toHaveBeenCalledWith("p1", { type: "text" });
    expect(loaded).toBe(1);
  });

  test("deleteOverlay clears selectedOverlayId when deleting the selected overlay", async () => {
    const { state } = makeSliceStore(createOverlaySlice, {
      project: { id: "p1" },
      tracks: [{ id: "t1", clips: [], overlays: [{ id: "o1" }] }],
      loadTracks: async () => {},
    });
    state().selectOverlay("o1");
    await state().deleteOverlay("o1");
    expect(state().selectedOverlayId).toBeNull();
    expect(apiMock.deleteOverlay).toHaveBeenCalledWith("o1");
  });

  test("deleteOverlay leaves selection alone when deleting a different overlay", async () => {
    const { state } = makeSliceStore(createOverlaySlice, {
      project: { id: "p1" },
      tracks: [{ id: "t1", clips: [], overlays: [{ id: "o1" }, { id: "o2" }] }],
      loadTracks: async () => {},
    });
    state().selectOverlay("o2");
    await state().deleteOverlay("o1");
    expect(state().selectedOverlayId).toBe("o2");
  });

  test("deleteOverlay sets pendingEmptyTrackId when track becomes empty", async () => {
    // Track starts with one overlay; loadTracks (mocked) flips state to an
    // empty track; the slice should then prompt for deletion.
    const harness = makeSliceStore(createOverlaySlice, {
      project: { id: "p1" },
      tracks: [{ id: "t1", clips: [], overlays: [{ id: "o1" }] }],
      loadTracks: async () => {
        harness.set({ tracks: [{ id: "t1", clips: [], overlays: [] }] });
      },
      pendingEmptyTrackId: null,
    });
    await harness.state().deleteOverlay("o1");
    expect(harness.state().pendingEmptyTrackId).toBe("t1");
  });

  test("deleteOverlay does NOT set pendingEmptyTrackId when track still has clips", async () => {
    const harness = makeSliceStore(createOverlaySlice, {
      project: { id: "p1" },
      tracks: [{ id: "t1", clips: [{ id: "c1" }], overlays: [{ id: "o1" }] }],
      loadTracks: async () => {
        harness.set({ tracks: [{ id: "t1", clips: [{ id: "c1" }], overlays: [] }] });
      },
      pendingEmptyTrackId: null,
    });
    await harness.state().deleteOverlay("o1");
    expect(harness.state().pendingEmptyTrackId).toBeNull();
  });

  test("updateOverlay forwards args and refreshes tracks", async () => {
    let loaded = 0;
    const { state } = makeSliceStore(createOverlaySlice, {
      project: { id: "p1" }, tracks: [],
      loadTracks: async () => { loaded++; },
    });
    await state().updateOverlay("o1", { x: 50 });
    expect(apiMock.updateOverlay).toHaveBeenCalledWith("o1", { x: 50 });
    expect(loaded).toBe(1);
  });
});
