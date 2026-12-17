import { describe, test, expect } from "bun:test";
import { createSelectionSlice } from "../selectionSlice";
import { makeSliceStore } from "./storeHarness";

describe("selectionSlice", () => {
  test("initial state is null/null", () => {
    const { state } = makeSliceStore(createSelectionSlice);
    expect(state().selectedTrackId).toBeNull();
    expect(state().selectedClipId).toBeNull();
  });

  test("selectTrack sets the track id", () => {
    const { state } = makeSliceStore(createSelectionSlice);
    state().selectTrack("track-1");
    expect(state().selectedTrackId).toBe("track-1");
  });

  test("selectTrack clears any selected clip - track ≠ clip", () => {
    const { state } = makeSliceStore(createSelectionSlice);
    state().selectClip("clip-1");
    expect(state().selectedClipId).toBe("clip-1");
    state().selectTrack("track-1");
    expect(state().selectedClipId).toBeNull();
  });

  test("selectClip does not affect track selection", () => {
    const { state } = makeSliceStore(createSelectionSlice);
    state().selectTrack("track-1");
    state().selectClip("clip-1");
    expect(state().selectedTrackId).toBe("track-1");
    expect(state().selectedClipId).toBe("clip-1");
  });

  test("selectTrack(null) deselects", () => {
    const { state } = makeSliceStore(createSelectionSlice);
    state().selectTrack("track-1");
    state().selectTrack(null);
    expect(state().selectedTrackId).toBeNull();
  });

  test("selectClip(null) deselects", () => {
    const { state } = makeSliceStore(createSelectionSlice);
    state().selectClip("clip-1");
    state().selectClip(null);
    expect(state().selectedClipId).toBeNull();
  });
});
