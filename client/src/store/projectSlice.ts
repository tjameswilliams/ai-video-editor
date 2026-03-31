import type { StateCreator } from "zustand";
import { api } from "../api/client";
import type { Project } from "../types";
import type { AppState } from "./index";

export interface ProjectSlice {
  project: Project | null;
  projects: Project[];
  loadProjects: () => Promise<void>;
  loadProject: (id: string) => Promise<void>;
  createProject: (name: string) => Promise<Project>;
  updateProject: (id: string, data: Record<string, unknown>) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
}

export const createProjectSlice: StateCreator<AppState, [], [], ProjectSlice> = (set, get) => ({
  project: null,
  projects: [],
  loadProjects: async () => {
    const projects = await api.listProjects();
    set({ projects });
  },
  loadProject: async (id: string) => {
    const project = await api.getProject(id);
    set({ project, tracks: [], messages: [], messagesLoaded: false, selectedTrackId: null, selectedClipId: null, contextStatus: null });
    await get().loadTracks();
    await Promise.all([get().loadMessages(), get().loadActivePlan()]);
  },
  createProject: async (name: string) => {
    const project = await api.createProject({ name });
    await get().loadProjects();
    await get().loadProject(project.id);
    return project;
  },
  updateProject: async (id: string, data: Record<string, unknown>) => {
    await api.updateProject(id, data);
    await get().loadProjects();
    if (get().project?.id === id) {
      const updated = await api.getProject(id);
      set({ project: updated });
    }
  },
  deleteProject: async (id: string) => {
    await api.deleteProject(id);
    if (get().project?.id === id) {
      set({ project: null, tracks: [], messages: [] });
    }
    await get().loadProjects();
  },
});
