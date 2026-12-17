import type { StateCreator } from "zustand";
import { api } from "../api/client";
import type { Folder } from "../types";
import type { AppState } from "./index";

export interface FolderSlice {
  folders: Folder[];
  // Explicit per-folder open/closed overrides. A folder with no entry uses the
  // default: closed, unless it contains the currently-loaded project. Toggling
  // records an explicit choice here that wins over the default.
  folderOpenOverrides: Record<string, boolean>;
  loadFolders: () => Promise<void>;
  createFolder: (name: string, parentId?: string) => Promise<Folder>;
  updateFolder: (id: string, data: Record<string, unknown>) => Promise<void>;
  deleteFolder: (id: string) => Promise<void>;
  toggleFolderCollapsed: (id: string) => void;
  moveProjectToFolder: (projectId: string, folderId: string | null) => Promise<void>;
}

export const createFolderSlice: StateCreator<AppState, [], [], FolderSlice> = (set, get) => ({
  folders: [],
  folderOpenOverrides: {},
  loadFolders: async () => {
    const folders = await api.listFolders();
    set({ folders });
  },
  createFolder: async (name: string, parentId?: string) => {
    const folder = await api.createFolder({ name, parentId });
    await get().loadFolders();
    return folder;
  },
  updateFolder: async (id: string, data: Record<string, unknown>) => {
    await api.updateFolder(id, data);
    await get().loadFolders();
  },
  deleteFolder: async (id: string) => {
    await api.deleteFolder(id);
    await get().loadFolders();
    await get().loadProjects();
  },
  toggleFolderCollapsed: (id: string) => {
    const state = get();
    const override = state.folderOpenOverrides[id];
    // Default open state: only the folder holding the current project.
    const defaultOpen = state.project?.folderId === id;
    const currentlyOpen = override !== undefined ? override : defaultOpen;
    set({
      folderOpenOverrides: { ...state.folderOpenOverrides, [id]: !currentlyOpen },
    });
  },
  moveProjectToFolder: async (projectId: string, folderId: string | null) => {
    await api.updateProject(projectId, { folderId });
    await get().loadProjects();
  },
});
