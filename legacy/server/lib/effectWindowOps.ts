/**
 * Effect window persistence used by the routes, the agent tools and the trim
 * cascade. A window row belongs to either a clip (clip-output seconds) or a
 * track (timeline seconds).
 */

import { db, schema } from "../db/client";
import { and, asc, eq } from "drizzle-orm";
import { newId } from "./nanoid";
import { EFFECT_GROUPS } from "../../infographics/clipEffects";
import { DEFAULT_WINDOW_TRANSITION, isEffectWindowEasing } from "../../infographics/effectWindows";

export type WindowOwner = { clipId: string } | { trackId: string };

export interface EffectWindowInput {
  effect: string;
  startTime: number;
  endTime: number;
  transitionIn?: number;
  transitionOut?: number;
  easing?: string;
}

const GROUP_IDS = new Set<string>(EFFECT_GROUPS.map((g) => g.id));

/** Tool-facing effect names -> effect group ids. */
export const TOOL_EFFECT_TO_GROUP: Record<string, string> = {
  chromatic_aberration: "chromaticAberration",
  vhs: "vhs",
  crt: "crt",
  chroma_key: "chromaKey",
  color_correction: "colorCorrection",
  look: "look",
  region: "region",
  glitch: "glitch",
  old_film: "film",
  duotone: "duotone",
  posterize: "posterize",
  halftone: "halftone",
  motion: "motion",
  letterbox: "letterbox",
  compression: "compression",
};

export function validateEffectWindow(body: Partial<EffectWindowInput>): { ok: true; value: EffectWindowInput } | { ok: false; error: string } {
  const { effect, startTime, endTime } = body;
  if (typeof effect !== "string" || !GROUP_IDS.has(effect)) return { ok: false, error: `effect must be one of: ${[...GROUP_IDS].join(", ")}` };
  if (typeof startTime !== "number" || !Number.isFinite(startTime) || startTime < 0) return { ok: false, error: "startTime must be a non-negative number" };
  if (typeof endTime !== "number" || !Number.isFinite(endTime) || endTime <= startTime) return { ok: false, error: "endTime must be greater than startTime" };
  const transitionIn = body.transitionIn ?? DEFAULT_WINDOW_TRANSITION;
  const transitionOut = body.transitionOut ?? DEFAULT_WINDOW_TRANSITION;
  for (const [name, v] of [["transitionIn", transitionIn], ["transitionOut", transitionOut]] as const) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return { ok: false, error: `${name} must be a non-negative number` };
  }
  const easing = body.easing ?? "easeInOut";
  if (!isEffectWindowEasing(easing)) return { ok: false, error: "easing must be linear, easeIn, easeOut or easeInOut" };
  return { ok: true, value: { effect, startTime, endTime, transitionIn, transitionOut, easing } };
}

export async function listEffectWindows(owner: WindowOwner) {
  const where = "clipId" in owner ? eq(schema.effectWindows.clipId, owner.clipId) : eq(schema.effectWindows.trackId, owner.trackId);
  return db.select().from(schema.effectWindows).where(where).orderBy(asc(schema.effectWindows.startTime));
}

export async function createEffectWindow(owner: WindowOwner, input: EffectWindowInput) {
  const now = new Date().toISOString();
  const row = {
    id: newId(),
    clipId: "clipId" in owner ? owner.clipId : null,
    trackId: "trackId" in owner ? owner.trackId : null,
    effect: input.effect,
    startTime: input.startTime,
    endTime: input.endTime,
    transitionIn: input.transitionIn ?? DEFAULT_WINDOW_TRANSITION,
    transitionOut: input.transitionOut ?? DEFAULT_WINDOW_TRANSITION,
    easing: input.easing ?? "easeInOut",
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(schema.effectWindows).values(row);
  return row;
}

/** Replace every window of one effect on the owner with a single new window. */
export async function replaceEffectWindows(owner: WindowOwner, input: EffectWindowInput) {
  await deleteEffectWindowsFor(owner, input.effect);
  return createEffectWindow(owner, input);
}

export async function deleteEffectWindowsFor(owner: WindowOwner, effect: string): Promise<void> {
  const ownerWhere = "clipId" in owner ? eq(schema.effectWindows.clipId, owner.clipId) : eq(schema.effectWindows.trackId, owner.trackId);
  await db.delete(schema.effectWindows).where(and(ownerWhere, eq(schema.effectWindows.effect, effect)));
}

/**
 * Keep clip windows inside the clip after a trim or speed change: drop
 * windows that start past the new end, clamp ones that overrun. Mirrors
 * cleanupClipZooms.
 */
export async function cleanupClipEffectWindows(clipId: string, newEffectiveDur: number): Promise<void> {
  const rows = await db.select().from(schema.effectWindows).where(eq(schema.effectWindows.clipId, clipId));
  const now = new Date().toISOString();
  for (const w of rows) {
    if (w.startTime >= newEffectiveDur) {
      await db.delete(schema.effectWindows).where(eq(schema.effectWindows.id, w.id));
    } else if (w.endTime > newEffectiveDur) {
      await db.update(schema.effectWindows).set({ endTime: newEffectiveDur, updatedAt: now }).where(eq(schema.effectWindows.id, w.id));
    }
  }
}

/**
 * Apply the timing arguments of set_clip_effect / set_track_effect. Returns a
 * summary fragment, or null when no timing argument was given.
 */
export async function applyEffectWindowArgs(
  owner: WindowOwner,
  toolEffect: string,
  args: Record<string, unknown>,
): Promise<{ ok: true; summary: string | null } | { ok: false; error: string }> {
  const group = TOOL_EFFECT_TO_GROUP[toolEffect];
  if (!group) return { ok: false, error: `Unknown effect ${toolEffect}` };
  if (args.whole_clip === true) {
    await deleteEffectWindowsFor(owner, group);
    return { ok: true, summary: "applies to the whole " + ("clipId" in owner ? "clip" : "track") };
  }
  const hasTiming = ["start_time", "end_time", "fade_in", "fade_out", "easing"].some((k) => args[k] !== undefined);
  if (!hasTiming) return { ok: true, summary: null };
  if (typeof args.start_time !== "number" || typeof args.end_time !== "number") {
    return { ok: false, error: "start_time and end_time are both required to time an effect (or pass whole_clip=true)" };
  }
  const parsed = validateEffectWindow({
    effect: group,
    startTime: args.start_time,
    endTime: args.end_time,
    transitionIn: typeof args.fade_in === "number" ? args.fade_in : undefined,
    transitionOut: typeof args.fade_out === "number" ? args.fade_out : undefined,
    easing: typeof args.easing === "string" ? args.easing : undefined,
  });
  if (!parsed.ok) return parsed;
  const row = await replaceEffectWindows(owner, parsed.value);
  return {
    ok: true,
    summary: `from ${row.startTime}s to ${row.endTime}s (fade in ${row.transitionIn}s, fade out ${row.transitionOut}s)`,
  };
}
