import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, asc } from "drizzle-orm";
import { newId } from "../nanoid";

/**
 * Workspace-organization tools. Unlike most tools these are NOT scoped to the
 * active project - folders are a global workspace concept and projects can be
 * moved between them. The `projectId` handler arg is used only as the default
 * subject for move_project_to_folder ("move the current project").
 *
 * Mirrors the HTTP logic in server/routes/folders.ts so the agent and the UI
 * stay in sync.
 */
export const folderTools: Record<string, ToolHandler> = {
  list_projects: async () => {
    const projects = await db
      .select({
        id: schema.projects.id,
        name: schema.projects.name,
        folderId: schema.projects.folderId,
      })
      .from(schema.projects)
      .orderBy(asc(schema.projects.name));
    return { success: true, result: projects };
  },

  list_folders: async () => {
    const folders = await db
      .select()
      .from(schema.folders)
      .orderBy(asc(schema.folders.order), asc(schema.folders.name));
    return { success: true, result: folders };
  },

  create_folder: async (args) => {
    const name = ((args.name as string) || "").trim() || "New Folder";
    const parentId = (args.parent_id as string) || null;

    if (parentId) {
      const [parent] = await db
        .select({ id: schema.folders.id })
        .from(schema.folders)
        .where(eq(schema.folders.id, parentId));
      if (!parent) {
        return { success: false, result: `Parent folder "${parentId}" not found.` };
      }
    }

    const id = newId();
    const now = new Date().toISOString();
    await db.insert(schema.folders).values({
      id,
      name,
      parentId,
      order: typeof args.order === "number" ? (args.order as number) : 0,
      createdAt: now,
      updatedAt: now,
    });
    const [folder] = await db.select().from(schema.folders).where(eq(schema.folders.id, id));
    return { success: true, result: folder };
  },

  rename_folder: async (args) => {
    const folderId = args.folder_id as string;
    const name = ((args.name as string) || "").trim();
    if (!name) {
      return { success: false, result: "A non-empty name is required." };
    }
    const [folder] = await db
      .select({ id: schema.folders.id })
      .from(schema.folders)
      .where(eq(schema.folders.id, folderId));
    if (!folder) {
      return { success: false, result: `Folder "${folderId}" not found.` };
    }
    await db
      .update(schema.folders)
      .set({ name, updatedAt: new Date().toISOString() })
      .where(eq(schema.folders.id, folderId));
    const [updated] = await db.select().from(schema.folders).where(eq(schema.folders.id, folderId));
    return { success: true, result: updated };
  },

  delete_folder: async (args) => {
    const folderId = args.folder_id as string;
    const [folder] = await db
      .select({ id: schema.folders.id })
      .from(schema.folders)
      .where(eq(schema.folders.id, folderId));
    if (!folder) {
      return { success: false, result: `Folder "${folderId}" not found.` };
    }
    const now = new Date().toISOString();
    // Move contained projects to root.
    await db
      .update(schema.projects)
      .set({ folderId: null, updatedAt: now })
      .where(eq(schema.projects.folderId, folderId));
    // Move sub-folders to root.
    await db
      .update(schema.folders)
      .set({ parentId: null, updatedAt: now })
      .where(eq(schema.folders.parentId, folderId));
    await db.delete(schema.folders).where(eq(schema.folders.id, folderId));
    return {
      success: true,
      result: `Folder deleted. Any projects and sub-folders it held were moved to the root.`,
    };
  },

  move_project_to_folder: async (args, projectId) => {
    const targetProjectId = (args.project_id as string) || projectId;
    if (!targetProjectId) {
      return { success: false, result: "No project specified and no active project." };
    }
    // folder_id null / "" / "root" all mean "move to root".
    const rawFolder = args.folder_id as string | null | undefined;
    const folderId = rawFolder && rawFolder !== "root" ? rawFolder : null;

    const [project] = await db
      .select({ id: schema.projects.id, name: schema.projects.name })
      .from(schema.projects)
      .where(eq(schema.projects.id, targetProjectId));
    if (!project) {
      return { success: false, result: `Project "${targetProjectId}" not found.` };
    }

    if (folderId) {
      const [folder] = await db
        .select({ id: schema.folders.id, name: schema.folders.name })
        .from(schema.folders)
        .where(eq(schema.folders.id, folderId));
      if (!folder) {
        return { success: false, result: `Folder "${folderId}" not found.` };
      }
      await db
        .update(schema.projects)
        .set({ folderId, updatedAt: new Date().toISOString() })
        .where(eq(schema.projects.id, targetProjectId));
      return {
        success: true,
        result: `Moved project "${project.name}" into folder "${folder.name}".`,
      };
    }

    await db
      .update(schema.projects)
      .set({ folderId: null, updatedAt: new Date().toISOString() })
      .where(eq(schema.projects.id, targetProjectId));
    return { success: true, result: `Moved project "${project.name}" to the root.` };
  },
};
