import { db, schema } from "../db/client";
import { eq, inArray } from "drizzle-orm";
import { newId } from "./nanoid";
import { getUploadsDir } from "./config";
import { resolve } from "path";
import { existsSync } from "fs";
import { copyFile, cp } from "fs/promises";

export interface CloneResult {
  newProjectId: string;
  counts: Record<string, number>;
}

function remapJsonIdArray(json: string | null | undefined, idMap: Map<string, string>): string | null {
  if (!json) return json ?? null;
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return json;
    const remapped = parsed.map((id) => (typeof id === "string" ? idMap.get(id) ?? id : id));
    return JSON.stringify(remapped);
  } catch {
    return json;
  }
}

async function copyUploadFile(
  oldFilePath: string,
  pathMap: Map<string, string>,
): Promise<string> {
  const cached = pathMap.get(oldFilePath);
  if (cached) return cached;

  const uploadsDir = getUploadsDir();
  const sourceAbs = resolve(uploadsDir, oldFilePath);
  const ext = oldFilePath.includes(".") ? oldFilePath.slice(oldFilePath.lastIndexOf(".")) : "";
  const newName = `${newId()}${ext}`;
  const destAbs = resolve(uploadsDir, newName);

  if (existsSync(sourceAbs)) {
    await copyFile(sourceAbs, destAbs);
  }
  pathMap.set(oldFilePath, newName);
  return newName;
}

async function copyThumbnailDir(oldClipId: string, newClipId: string): Promise<void> {
  const thumbRoot = resolve(getUploadsDir(), ".thumbnails");
  const sourceDir = resolve(thumbRoot, oldClipId);
  if (!existsSync(sourceDir)) return;
  const destDir = resolve(thumbRoot, newClipId);
  await cp(sourceDir, destDir, { recursive: true });
}

/**
 * Deep-clone a project and all its child rows into a brand-new project.
 *
 * Structured in two phases so a mid-clone failure can't leave a half-populated
 * "ghost" project behind:
 *   1. (async) Read every source row and copy the referenced upload/thumbnail
 *      files, building the full set of new rows in memory. No DB writes happen
 *      here, so a failure aborts before anything is persisted.
 *   2. (sync)  Insert every row inside a single db.transaction - better-sqlite3
 *      /bun:sqlite transactions are synchronous, which is why all awaited file
 *      IO has to finish first. Any insert failure rolls the whole thing back.
 *
 * File copies are done first and are intentionally NOT transactional; an
 * orphaned copied file on failure is harmless (it's just unreferenced bytes),
 * whereas an orphaned DB row is a corrupt project.
 */
export async function cloneProject(sourceProjectId: string, newName?: string): Promise<CloneResult> {
  const [source] = await db.select().from(schema.projects).where(eq(schema.projects.id, sourceProjectId));
  if (!source) throw new Error("Project not found");

  const newProjectId = newId();
  const now = new Date().toISOString();
  const counts: Record<string, number> = {};

  // ID + path maps (used to remap FKs and dedupe disk copies)
  const trackMap = new Map<string, string>();
  const clipMap = new Map<string, string>();
  const hotspotMap = new Map<string, string>();
  const assetMap = new Map<string, string>();
  const pathMap = new Map<string, string>();

  // ===== Phase 1: read + copy files + build rows (no DB writes) =====

  // 1. Project row
  const projectRow: typeof schema.projects.$inferInsert = {
    id: newProjectId,
    name: newName?.trim() || `${source.name} (Copy)`,
    description: source.description ?? "",
    folderId: source.folderId ?? null,
    frameRate: source.frameRate ?? 30,
    resolution: source.resolution ?? "1920x1080",
    createdAt: now,
    updatedAt: now,
  };

  // 2. Tracks
  const sourceTracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, sourceProjectId));
  for (const t of sourceTracks) trackMap.set(t.id, newId());
  const newTrackRows = sourceTracks.map((t: typeof schema.tracks.$inferSelect) => ({
    ...t,
    id: trackMap.get(t.id)!,
    projectId: newProjectId,
    createdAt: now,
    updatedAt: now,
  }));
  counts.tracks = sourceTracks.length;

  // 3. Clips (file copies + thumbnail dir copies)
  const sourceTrackIds = sourceTracks.map((t: typeof schema.tracks.$inferSelect) => t.id);
  const sourceClips = sourceTrackIds.length
    ? await db.select().from(schema.clips).where(inArray(schema.clips.trackId, sourceTrackIds))
    : [];
  for (const c of sourceClips) clipMap.set(c.id, newId());

  const newClipRows: (typeof schema.clips.$inferInsert)[] = [];
  for (const c of sourceClips) {
    const newClipId = clipMap.get(c.id)!;
    const newFilePath = await copyUploadFile(c.filePath, pathMap);

    let newThumbnailsPath: string | null | undefined = c.thumbnailsPath;
    if (c.thumbnailsPath) {
      await copyThumbnailDir(c.id, newClipId);
      // Source path looks like .../uploads/.thumbnails/<oldClipId>
      newThumbnailsPath = c.thumbnailsPath.replace(c.id, newClipId);
    }

    newClipRows.push({
      ...c,
      id: newClipId,
      trackId: trackMap.get(c.trackId)!,
      filePath: newFilePath,
      thumbnailsPath: newThumbnailsPath,
      linkedClipId: c.linkedClipId ? clipMap.get(c.linkedClipId) ?? null : null,
      createdAt: now,
      updatedAt: now,
    });
  }
  counts.clips = newClipRows.length;

  // 4. Overlays (track-scoped)
  const sourceOverlays = sourceTrackIds.length
    ? await db.select().from(schema.overlays).where(inArray(schema.overlays.trackId, sourceTrackIds))
    : [];
  const newOverlayRows = sourceOverlays.map((o: typeof schema.overlays.$inferSelect) => ({
    ...o,
    id: newId(),
    trackId: trackMap.get(o.trackId)!,
    createdAt: now,
    updatedAt: now,
  }));
  counts.overlays = sourceOverlays.length;

  // 5. Transcriptions
  const sourceTranscriptions = sourceTrackIds.length
    ? await db.select().from(schema.transcriptions).where(inArray(schema.transcriptions.trackId, sourceTrackIds))
    : [];
  const newTranscriptionRows = sourceTranscriptions.map((t: typeof schema.transcriptions.$inferSelect) => ({
    ...t,
    id: newId(),
    trackId: trackMap.get(t.trackId)!,
    createdAt: now,
  }));
  counts.transcriptions = sourceTranscriptions.length;

  // 6. Transcription embeddings
  const sourceEmbeddings = sourceTrackIds.length
    ? await db.select().from(schema.transcriptionEmbeddings).where(inArray(schema.transcriptionEmbeddings.trackId, sourceTrackIds))
    : [];
  const newEmbeddingRows = sourceEmbeddings.map((e: typeof schema.transcriptionEmbeddings.$inferSelect) => ({
    ...e,
    id: newId(),
    trackId: trackMap.get(e.trackId)!,
    createdAt: now,
  }));
  counts.transcriptionEmbeddings = sourceEmbeddings.length;

  // 7. Transitions (need both trackId + clipAId/clipBId remap)
  const sourceTransitions = sourceTrackIds.length
    ? await db.select().from(schema.transitions).where(inArray(schema.transitions.trackId, sourceTrackIds))
    : [];
  const newTransitionRows = sourceTransitions.map((tr: typeof schema.transitions.$inferSelect) => ({
    ...tr,
    id: newId(),
    trackId: trackMap.get(tr.trackId)!,
    clipAId: clipMap.get(tr.clipAId) ?? tr.clipAId,
    clipBId: clipMap.get(tr.clipBId) ?? tr.clipBId,
    createdAt: now,
    updatedAt: now,
  }));
  counts.transitions = sourceTransitions.length;

  // 8. Scene descriptions (need trackId + clipId remap + frame file copy)
  const sourceScenes = sourceTrackIds.length
    ? await db.select().from(schema.sceneDescriptions).where(inArray(schema.sceneDescriptions.trackId, sourceTrackIds))
    : [];
  const newSceneRows: (typeof schema.sceneDescriptions.$inferInsert)[] = [];
  for (const s of sourceScenes) {
    const newFramePath = await copyUploadFile(s.frameFilePath, pathMap);
    newSceneRows.push({
      ...s,
      id: newId(),
      trackId: trackMap.get(s.trackId)!,
      clipId: clipMap.get(s.clipId) ?? s.clipId,
      frameFilePath: newFramePath,
      createdAt: now,
    });
  }
  counts.sceneDescriptions = newSceneRows.length;

  // 9. Hotspots (clip-scoped) - collect map first so clip_zooms.sourceHotspotIds can remap
  const sourceClipIds = sourceClips.map((c: typeof schema.clips.$inferSelect) => c.id);
  const sourceHotspots = sourceClipIds.length
    ? await db.select().from(schema.hotspots).where(inArray(schema.hotspots.clipId, sourceClipIds))
    : [];
  for (const h of sourceHotspots) hotspotMap.set(h.id, newId());
  const newHotspotRows = sourceHotspots.map((h: typeof schema.hotspots.$inferSelect) => ({
    ...h,
    id: hotspotMap.get(h.id)!,
    clipId: clipMap.get(h.clipId)!,
    createdAt: now,
    updatedAt: now,
  }));
  counts.hotspots = sourceHotspots.length;

  // 10. Clip zooms (need clipId remap + sourceHotspotIds JSON remap)
  const sourceZooms = sourceClipIds.length
    ? await db.select().from(schema.clipZooms).where(inArray(schema.clipZooms.clipId, sourceClipIds))
    : [];
  const newZoomRows = sourceZooms.map((z: typeof schema.clipZooms.$inferSelect) => ({
    ...z,
    id: newId(),
    clipId: clipMap.get(z.clipId)!,
    sourceHotspotIds: remapJsonIdArray(z.sourceHotspotIds, hotspotMap),
    createdAt: now,
    updatedAt: now,
  }));
  counts.clipZooms = sourceZooms.length;

  // 11. Chat messages
  const sourceMessages = await db.select().from(schema.chatMessages).where(eq(schema.chatMessages.projectId, sourceProjectId));
  const newMessageRows = sourceMessages.map((m: typeof schema.chatMessages.$inferSelect) => ({
    ...m,
    id: newId(),
    projectId: newProjectId,
  }));
  counts.chatMessages = sourceMessages.length;

  // 12. Markers
  const sourceMarkers = await db.select().from(schema.markers).where(eq(schema.markers.projectId, sourceProjectId));
  const newMarkerRows = sourceMarkers.map((m: typeof schema.markers.$inferSelect) => ({
    ...m,
    id: newId(),
    projectId: newProjectId,
    createdAt: now,
  }));
  counts.markers = sourceMarkers.length;

  // 13. Plans
  const sourcePlans = await db.select().from(schema.plans).where(eq(schema.plans.projectId, sourceProjectId));
  const newPlanRows = sourcePlans.map((p: typeof schema.plans.$inferSelect) => ({
    ...p,
    id: newId(),
    projectId: newProjectId,
    createdAt: now,
    updatedAt: now,
  }));
  counts.plans = sourcePlans.length;

  // 14. Assets (file copies, dedupe via pathMap, remap sourceClipId/sourceAssetIds)
  const sourceAssets = await db.select().from(schema.assets).where(eq(schema.assets.projectId, sourceProjectId));
  for (const a of sourceAssets) assetMap.set(a.id, newId());

  const newAssetRows: (typeof schema.assets.$inferInsert)[] = [];
  for (const a of sourceAssets) {
    const newAssetFilePath = await copyUploadFile(a.filePath, pathMap);
    newAssetRows.push({
      ...a,
      id: assetMap.get(a.id)!,
      projectId: newProjectId,
      filePath: newAssetFilePath,
      sourceClipId: a.sourceClipId ? clipMap.get(a.sourceClipId) ?? null : null,
      sourceAssetIds: remapJsonIdArray(a.sourceAssetIds, assetMap),
      createdAt: now,
      updatedAt: now,
    });
  }
  counts.assets = newAssetRows.length;

  // 15. Asset embeddings
  const sourceAssetIds = sourceAssets.map((a: typeof schema.assets.$inferSelect) => a.id);
  const sourceAssetEmbeddings = sourceAssetIds.length
    ? await db.select().from(schema.assetEmbeddings).where(inArray(schema.assetEmbeddings.assetId, sourceAssetIds))
    : [];
  const newAssetEmbeddingRows = sourceAssetEmbeddings.map((e: typeof schema.assetEmbeddings.$inferSelect) => ({
    ...e,
    id: newId(),
    assetId: assetMap.get(e.assetId)!,
    createdAt: now,
  }));
  counts.assetEmbeddings = sourceAssetEmbeddings.length;

  // 16. Project ↔ styleguide attachments (M2M; styleguides themselves are global)
  const sourceAttachments = await db.select().from(schema.projectStyleguides)
    .where(eq(schema.projectStyleguides.projectId, sourceProjectId));
  const newAttachmentRows = sourceAttachments.map((a: typeof schema.projectStyleguides.$inferSelect) => ({
    projectId: newProjectId,
    styleguideId: a.styleguideId,
    attachedAt: now,
  }));
  counts.styleguideAttachments = sourceAttachments.length;

  // ===== Phase 2: persist everything atomically =====
  db.transaction((tx: typeof db) => {
    tx.insert(schema.projects).values(projectRow).run();
    if (newTrackRows.length) tx.insert(schema.tracks).values(newTrackRows).run();
    if (newClipRows.length) tx.insert(schema.clips).values(newClipRows).run();
    if (newOverlayRows.length) tx.insert(schema.overlays).values(newOverlayRows).run();
    if (newTranscriptionRows.length) tx.insert(schema.transcriptions).values(newTranscriptionRows).run();
    if (newEmbeddingRows.length) tx.insert(schema.transcriptionEmbeddings).values(newEmbeddingRows).run();
    if (newTransitionRows.length) tx.insert(schema.transitions).values(newTransitionRows).run();
    if (newSceneRows.length) tx.insert(schema.sceneDescriptions).values(newSceneRows).run();
    if (newHotspotRows.length) tx.insert(schema.hotspots).values(newHotspotRows).run();
    if (newZoomRows.length) tx.insert(schema.clipZooms).values(newZoomRows).run();
    if (newMessageRows.length) tx.insert(schema.chatMessages).values(newMessageRows).run();
    if (newMarkerRows.length) tx.insert(schema.markers).values(newMarkerRows).run();
    if (newPlanRows.length) tx.insert(schema.plans).values(newPlanRows).run();
    if (newAssetRows.length) tx.insert(schema.assets).values(newAssetRows).run();
    if (newAssetEmbeddingRows.length) tx.insert(schema.assetEmbeddings).values(newAssetEmbeddingRows).run();
    if (newAttachmentRows.length) tx.insert(schema.projectStyleguides).values(newAttachmentRows).run();
  });

  return { newProjectId, counts };
}
