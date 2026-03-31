import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "./nanoid";
import { type EntitySnapshot } from "./types";
import { backupFile, recordAction, garbageCollect } from "./undoManager";

export async function snapshotTrack(trackId: string): Promise<EntitySnapshot> {
  const [row] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
  return { table: "tracks", id: trackId, row: (row as Record<string, unknown>) || null };
}

export async function snapshotClip(clipId: string): Promise<EntitySnapshot> {
  const [row] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  return { table: "clips", id: clipId, row: (row as Record<string, unknown>) || null };
}

export async function snapshotAllClips(trackId: string): Promise<EntitySnapshot[]> {
  const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
  return clips.map((c) => ({ table: "clips" as const, id: c.id, row: c as unknown as Record<string, unknown> }));
}

export async function withUndo(opts: {
  undoContext: { groupId: string; seq: number } | undefined;
  projectId: string;
  toolName: string;
  label: string;
  source?: "agent" | "ui";
  snapshotBefore: () => Promise<{ snapshots: EntitySnapshot[]; filesToBackup?: string[] }>;
  execute: (actionId: string) => Promise<{ result: unknown; filesCreated?: string[] }>;
  snapshotAfter: () => Promise<EntitySnapshot[]>;
}): Promise<{ success: boolean; result: unknown }> {
  const actionId = newId();
  let beforeSnapshots: EntitySnapshot[] = [];
  let fileBackups: Array<{ originalPath: string; backupPath: string }> = [];

  if (opts.undoContext) {
    const before = await opts.snapshotBefore();
    beforeSnapshots = before.snapshots;
    if (before.filesToBackup) {
      for (const f of before.filesToBackup) {
        const backup = await backupFile(f, actionId);
        fileBackups.push(backup);
      }
    }
  }

  const { result, filesCreated } = await opts.execute(actionId);

  if (opts.undoContext) {
    const afterSnapshots = await opts.snapshotAfter();
    await recordAction({
      projectId: opts.projectId,
      groupId: opts.undoContext.groupId,
      groupLabel: opts.label,
      seq: opts.undoContext.seq,
      toolName: opts.toolName,
      source: opts.source || "agent",
      beforeState: beforeSnapshots,
      afterState: afterSnapshots,
      fileBackups: fileBackups.length > 0 ? fileBackups : undefined,
      filesCreated,
    });
    garbageCollect(opts.projectId).catch(() => {});
  }

  return { success: true, result };
}
