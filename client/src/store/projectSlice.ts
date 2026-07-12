import type { StateCreator } from "zustand";
import { api } from "../api/client";
import type { Project } from "../types";
import type { AppState } from "./index";

export interface ProjectSlice {
  project: Project | null;
  projects: Project[];
  loadProjects: () => Promise<void>;
  loadProject: (id: string) => Promise<void>;
  createProject: (input: { name: string; resolution?: string; frameRate?: number }) => Promise<Project>;
  updateProject: (id: string, data: Record<string, unknown>) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
  cloneProject: (id: string, newName?: string) => Promise<Project>;
}

export const createProjectSlice: StateCreator<AppState, [], [], ProjectSlice> = (set, get) => ({
  project: null,
  projects: [],
  loadProjects: async () => {
    const projects = await api.listProjects();
    set({ projects });
  },
  loadProject: async (id: string) => {
    // Dynamic import avoids a static cycle (projectSlice → chatStream → store).
    const chatStream = await import("../lib/chatStream");
    // Stop watching the previous project's background run (it keeps running).
    chatStream.detachFocusedStream();
    const project = await api.getProject(id);
    // Clearing activeStyleguideId here keeps project/styleguide modes mutually exclusive.
    set({ project, tracks: [], messages: [], messagesLoaded: false, selectedTrackId: null, selectedClipId: null, contextStatus: null, activeStyleguideId: null, activeStyleguide: null });
    await get().loadTracks();
    await Promise.all([get().loadMessages(), get().loadActivePlan(), get().loadProjectStyleguides()]);
    // If this project has a background run still going, reattach and stream it.
    void chatStream.reattachActiveRun();
  },
  createProject: async (input) => {
    const project = await api.createProject(input);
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
  cloneProject: async (id: string, newName?: string) => {
    const { project } = await api.cloneProject(id, newName);
    await get().loadProjects();
    await get().loadProject(project.id);
    return project;
  },
});
