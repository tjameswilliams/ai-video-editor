import { describe, test, expect, mock, beforeEach } from "bun:test";

const apiMock = {
  listProjects: mock(async () => [] as Array<{ id: string; name: string }>),
  getProject: mock(async (id: string) => ({ id, name: "Updated" })),
  createProject: mock(async (_data: unknown) => ({ id: "new-p", name: "n" })),
  updateProject: mock(async (_id: string, _data: unknown) => undefined),
  deleteProject: mock(async (_id: string) => undefined),
};
mock.module("../../api/client", () => ({ api: apiMock }));

const { createProjectSlice } = await import("../projectSlice");
const { makeSliceStore } = await import("./storeHarness");

beforeEach(() => {
  apiMock.listProjects.mockClear();
  apiMock.getProject.mockClear();
  apiMock.createProject.mockClear();
  apiMock.updateProject.mockClear();
  apiMock.deleteProject.mockClear();
  apiMock.listProjects.mockResolvedValue([] as any);
});

describe("projectSlice", () => {
  test("loadProjects populates the projects array", async () => {
    apiMock.listProjects.mockResolvedValueOnce([{ id: "p1", name: "Alpha" }] as any);
    const { state } = makeSliceStore(createProjectSlice);
    await state().loadProjects();
    expect(state().projects).toEqual([{ id: "p1", name: "Alpha" }] as any);
  });

  test("deleteProject clears the current project if it matches", async () => {
    let loadProjectsCalls = 0;
    apiMock.listProjects.mockImplementation(async () => { loadProjectsCalls++; return []; });
    const harness = makeSliceStore(createProjectSlice, {
      tracks: [{ id: "t1" }], messages: [{ id: "m1" }],
    });
    harness.set({ project: { id: "p1", name: "Alpha" } });

    await harness.state().deleteProject("p1");
    expect(harness.state().project).toBeNull();
    expect(harness.state().tracks).toEqual([]);
    expect(harness.state().messages).toEqual([]);
    expect(apiMock.deleteProject).toHaveBeenCalledWith("p1");
    expect(loadProjectsCalls).toBe(1);
  });

  test("deleteProject does NOT clear project when deleting a different one", async () => {
    apiMock.listProjects.mockResolvedValue([] as any);
    const harness = makeSliceStore(createProjectSlice, {
      tracks: [{ id: "t1" }], messages: [{ id: "m1" }],
    });
    harness.set({ project: { id: "p1", name: "Alpha" } });

    await harness.state().deleteProject("p2");
    expect(harness.state().project).toEqual({ id: "p1", name: "Alpha" } as any);
    expect(harness.state().tracks).toEqual([{ id: "t1" }]);
  });

  test("updateProject re-fetches when updating the current project", async () => {
    apiMock.listProjects.mockResolvedValue([] as any);
    apiMock.getProject.mockResolvedValueOnce({ id: "p1", name: "Renamed" } as any);
    const harness = makeSliceStore(createProjectSlice);
    harness.set({ project: { id: "p1", name: "Old" } });

    await harness.state().updateProject("p1", { name: "Renamed" });
    expect(harness.state().project).toEqual({ id: "p1", name: "Renamed" } as any);
    expect(apiMock.getProject).toHaveBeenCalledWith("p1");
  });

  test("updateProject skips re-fetch when updating a different project", async () => {
    apiMock.listProjects.mockResolvedValue([] as any);
    const harness = makeSliceStore(createProjectSlice);
    harness.set({ project: { id: "p1", name: "Stay" } });

    await harness.state().updateProject("p2", { name: "Other" });
    expect(apiMock.getProject).not.toHaveBeenCalled();
    expect(harness.state().project).toEqual({ id: "p1", name: "Stay" } as any);
  });
});
