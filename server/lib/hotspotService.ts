/**
 * Shared CRUD logic for hotspots - used by both the REST routes and the
 * chat-agent tools. Every mutation calls `regenerateZoomsForClip` so the
 * derived `clip_zooms` rows stay in sync with hotspot edits.
 */
import { db, schema } from "../db/client";
import { eq, asc } from "drizzle-orm";
import { newId } from "./nanoid";
import { computeEffectiveDuration } from "./video";
import { defaultsForKind, isHotspotKind, type HotspotKind } from "./hotspotDefaults";
import { regenerateZoomsForClip } from "./hotspotRegenerate";

type HotspotRow = typeof schema.hotspots.$inferSelect;

export interface HotspotCreateInput {
  time: number;
  targetX: number;
  targetY: number;
  kind?: string;
  scale?: number;
  preRoll?: number;
  holdAfter?: number;
  transitionIn?: number;
  transitionOut?: number;
  easing?: string;
  enabled?: number;
  label?: string;
}

export interface HotspotUpdateInput extends Partial<HotspotCreateInput> {}

/**
 * Validate basic field invariants. Returns an error message or null if OK.
 * Time-bounds are checked against the clip's effective duration.
 */
async function validate(
  clipId: string,
  patch: { time?: number; targetX?: number; targetY?: number; kind?: string },
): Promise<string | null> {
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return "clip not found";
  if (clip.type !== "video") return "hotspots are only valid on video clips";

  if (patch.kind !== undefined && !isHotspotKind(patch.kind)) {
    return `kind must be one of: click, typing, scroll, look (got: ${patch.kind})`;
  }
  if (patch.targetX !== undefined && (patch.targetX < 0 || patch.targetX > 100)) {
    return "targetX must be in [0, 100]";
  }
  if (patch.targetY !== undefined && (patch.targetY < 0 || patch.targetY > 100)) {
    return "targetY must be in [0, 100]";
  }
  if (patch.time !== undefined) {
    const trimStart = clip.trimStart || 0;
    const trimEnd = clip.trimEnd || clip.duration || 0;
    const effDur = computeEffectiveDuration(
      trimEnd - trimStart,
      clip.speed || 1,
      clip.speedRampIn || 0,
      clip.speedRampOut || 0,
    );
    if (patch.time < -0.001 || patch.time > effDur + 0.001) {
      return `time must be in [0, ${effDur.toFixed(2)}s]`;
    }
  }
  return null;
}

export async function listHotspots(clipId: string): Promise<HotspotRow[]> {
  return db.select().from(schema.hotspots)
    .where(eq(schema.hotspots.clipId, clipId))
    .orderBy(asc(schema.hotspots.time));
}

export async function createHotspot(
  clipId: string,
  input: HotspotCreateInput,
): Promise<{ row: HotspotRow } | { error: string }> {
  const err = await validate(clipId, { time: input.time, targetX: input.targetX, targetY: input.targetY, kind: input.kind });
  if (err) return { error: err };

  const kind = (isHotspotKind(input.kind) ? input.kind : "click") as HotspotKind;
  const defaults = defaultsForKind(kind);

  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.hotspots).values({
    id,
    clipId,
    time: input.time,
    targetX: input.targetX,
    targetY: input.targetY,
    kind,
    scale: input.scale ?? defaults.scale,
    preRoll: input.preRoll ?? defaults.preRoll,
    holdAfter: input.holdAfter ?? defaults.holdAfter,
    transitionIn: input.transitionIn ?? defaults.transitionIn,
    transitionOut: input.transitionOut ?? defaults.transitionOut,
    easing: input.easing ?? defaults.easing,
    enabled: input.enabled ?? 1,
    label: input.label ?? "",
    order: 0,
    createdAt: now,
    updatedAt: now,
  });

  await regenerateZoomsForClip(clipId);
  const [row] = await db.select().from(schema.hotspots).where(eq(schema.hotspots.id, id));
  return { row };
}

export async function updateHotspot(
  hotspotId: string,
  input: HotspotUpdateInput,
): Promise<{ row: HotspotRow } | { error: string }> {
  const [existing] = await db.select().from(schema.hotspots).where(eq(schema.hotspots.id, hotspotId));
  if (!existing) return { error: "hotspot not found" };

  const err = await validate(existing.clipId, input);
  if (err) return { error: err };

  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };

  // If kind is changing AND the user didn't supply per-field overrides,
  // re-apply that kind's defaults for the unset fields. This makes the
  // "switch a click to typing" UX clean - scale/holdAfter follow the kind.
  let kindChanged = false;
  if (input.kind !== undefined && isHotspotKind(input.kind) && input.kind !== existing.kind) {
    kindChanged = true;
    updates.kind = input.kind;
    const defaults = defaultsForKind(input.kind);
    if (input.scale === undefined) updates.scale = defaults.scale;
    if (input.preRoll === undefined) updates.preRoll = defaults.preRoll;
    if (input.holdAfter === undefined) updates.holdAfter = defaults.holdAfter;
    if (input.transitionIn === undefined) updates.transitionIn = defaults.transitionIn;
    if (input.transitionOut === undefined) updates.transitionOut = defaults.transitionOut;
    if (input.easing === undefined) updates.easing = defaults.easing;
  }

  // Apply explicit overrides (these win over kind-change defaults above)
  if (input.time !== undefined) updates.time = input.time;
  if (input.targetX !== undefined) updates.targetX = input.targetX;
  if (input.targetY !== undefined) updates.targetY = input.targetY;
  if (input.scale !== undefined) updates.scale = input.scale;
  if (input.preRoll !== undefined) updates.preRoll = input.preRoll;
  if (input.holdAfter !== undefined) updates.holdAfter = input.holdAfter;
  if (input.transitionIn !== undefined) updates.transitionIn = input.transitionIn;
  if (input.transitionOut !== undefined) updates.transitionOut = input.transitionOut;
  if (input.easing !== undefined) updates.easing = input.easing;
  if (input.enabled !== undefined) updates.enabled = input.enabled;
  if (input.label !== undefined) updates.label = input.label;

  await db.update(schema.hotspots).set(updates).where(eq(schema.hotspots.id, hotspotId));
  await regenerateZoomsForClip(existing.clipId);

  const [row] = await db.select().from(schema.hotspots).where(eq(schema.hotspots.id, hotspotId));
  // Acknowledge kindChanged in returned shape (no behavior change, just keeps lints quiet)
  void kindChanged;
  return { row };
}

export async function deleteHotspot(hotspotId: string): Promise<{ ok: true; clipId: string } | { error: string }> {
  const [existing] = await db.select().from(schema.hotspots).where(eq(schema.hotspots.id, hotspotId));
  if (!existing) return { error: "hotspot not found" };
  await db.delete(schema.hotspots).where(eq(schema.hotspots.id, hotspotId));
  await regenerateZoomsForClip(existing.clipId);
  return { ok: true, clipId: existing.clipId };
}
