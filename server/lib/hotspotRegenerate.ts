/**
 * Regenerate the derived `clip_zooms` rows for a clip from its hotspots.
 *
 * Hotspots are the source of truth: each enabled hotspot turns into a
 * "raw region" (time ± preRoll/holdAfter) carrying its own scale, target,
 * easing, and transitions. The shared `shapeRegionsToSuggestions` then
 * merges nearby ones, applies cooldown, drops sub-minimums, and the
 * results get inserted as `clip_zooms` rows with `sourceHotspotIds` set.
 *
 * Manual zoom rows (where `sourceHotspotIds IS NULL`) are never touched.
 */
import { db, schema } from "../db/client";
import { eq, and, isNotNull, asc } from "drizzle-orm";
import { newId } from "./nanoid";
import { computeEffectiveDuration } from "./video";
import {
  shapeRegionsToSuggestions,
  type RawZoomRegion,
} from "./zoomShaping";
import type { ZoomEasing } from "../../infographics/zoom";

interface RegenerateResult {
  zoomCount: number;
  hotspotCount: number;
}

/**
 * Pure function exposed for testing — given a list of hotspot rows + the
 * clip's effective duration, returns the shaped zoom regions that should
 * exist on the clip. Used by both the DB-mutating wrapper below and unit tests.
 */
export function buildDerivedRegions(
  hotspots: Array<typeof schema.hotspots.$inferSelect>,
  effectiveDur: number,
) {
  const enabled = hotspots
    .filter((h) => h.enabled !== 0)
    .sort((a, b) => a.time - b.time);
  if (enabled.length === 0) return [];

  const raw: RawZoomRegion[] = enabled.map((h) => {
    const preRoll = h.preRoll ?? 0.5;
    const holdAfter = h.holdAfter ?? 1.5;
    return {
      startTime: Math.max(0, h.time - preRoll),
      endTime: Math.min(effectiveDur, h.time + holdAfter),
      rawStart: h.time,
      centerX: h.targetX,
      centerY: h.targetY,
      scale: h.scale ?? 2.0,
      transitionIn: h.transitionIn ?? 0.3,
      transitionOut: h.transitionOut ?? 0.55,
      easing: ((h.easing ?? "easeInOut") as ZoomEasing),
      weight: 1,
      sourceIds: [h.id],
    };
  });

  return shapeRegionsToSuggestions(raw);
}

/**
 * Replace all hotspot-derived `clip_zooms` rows on a clip with freshly
 * shaped regions from the current hotspots. Manual zoom rows survive.
 */
export async function regenerateZoomsForClip(clipId: string): Promise<RegenerateResult> {
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return { zoomCount: 0, hotspotCount: 0 };
  if (clip.type !== "video") return { zoomCount: 0, hotspotCount: 0 };

  const trimStart = clip.trimStart || 0;
  const trimEnd = clip.trimEnd || clip.duration || 0;
  const effectiveDur = computeEffectiveDuration(
    trimEnd - trimStart,
    clip.speed || 1,
    clip.speedRampIn || 0,
    clip.speedRampOut || 0,
  );

  const hotspots = await db.select().from(schema.hotspots)
    .where(eq(schema.hotspots.clipId, clipId))
    .orderBy(asc(schema.hotspots.time));

  // Wipe existing derived rows; manual zooms (sourceHotspotIds IS NULL) survive.
  await db.delete(schema.clipZooms).where(and(
    eq(schema.clipZooms.clipId, clipId),
    isNotNull(schema.clipZooms.sourceHotspotIds),
  ));

  if (hotspots.length === 0) return { zoomCount: 0, hotspotCount: 0 };

  const regions = buildDerivedRegions(hotspots, effectiveDur);

  const now = new Date().toISOString();
  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    await db.insert(schema.clipZooms).values({
      id: newId(),
      clipId,
      startTime: r.startTime,
      endTime: r.endTime,
      transitionIn: r.transitionIn,
      transitionOut: r.transitionOut,
      targetX: r.centerX,
      targetY: r.centerY,
      scale: r.scale,
      easing: r.easing,
      order: i,
      sourceHotspotIds: JSON.stringify(r.sourceIds),
      createdAt: now,
      updatedAt: now,
    });
  }

  return { zoomCount: regions.length, hotspotCount: hotspots.length };
}
