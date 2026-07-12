import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { computeEffectiveDuration } from "./video";

/** Easing curves a zoom region may use. Shared by the chat tool and the route. */
export const VALID_EASINGS = new Set(["linear", "easeIn", "easeOut", "easeInOut"]);

export function isValidEasing(easing: unknown): boolean {
  return typeof easing === "string" && VALID_EASINGS.has(easing);
}

/**
 * Effective (speed/ramp-adjusted) duration of a clip's trimmed span, or null
 * when the clip doesn't exist.
 */
export async function getEffectiveDur(clipId: string): Promise<number | null> {
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return null;
  const trimStart = clip.trimStart || 0;
  const trimEnd = clip.trimEnd || clip.duration || 0;
  return computeEffectiveDuration(
    trimEnd - trimStart,
    clip.speed || 1,
    clip.speedRampIn || 0,
    clip.speedRampOut || 0,
  );
}

export interface ValidationCheck {
  startTime: number;
  endTime: number;
  transitionIn: number;
  transitionOut: number;
}

/**
 * Validate a proposed zoom region against the clip's duration and any existing
 * regions. Returns an error string, or null when the region is valid. When
 * updating an existing region, pass its id as `excludeId` so it isn't compared
 * against itself for overlap.
 */
export async function validateRegion(
  clipId: string,
  region: ValidationCheck,
  excludeId?: string,
): Promise<string | null> {
  if (region.endTime <= region.startTime) return "endTime must be greater than startTime";
  const dur = region.endTime - region.startTime;
  if (dur < region.transitionIn + region.transitionOut + 0.05) {
    return "region too short for the requested transitions (need at least 50ms held)";
  }
  const effDur = await getEffectiveDur(clipId);
  if (effDur === null) return "clip not found";
  if (region.startTime < -0.001 || region.endTime > effDur + 0.001) {
    return `region must be within clip duration [0, ${effDur.toFixed(2)}s]`;
  }
  const others = await db.select().from(schema.clipZooms)
    .where(eq(schema.clipZooms.clipId, clipId));
  for (const o of others) {
    if (excludeId && o.id === excludeId) continue;
    if (region.startTime < o.endTime && region.endTime > o.startTime) {
      return `overlaps with existing zoom region (${o.startTime.toFixed(2)}-${o.endTime.toFixed(2)}s)`;
    }
  }
  return null;
}
