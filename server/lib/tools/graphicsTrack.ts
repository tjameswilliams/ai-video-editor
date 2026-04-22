/**
 * Shared helpers for routing infographic overlays to the right track.
 *
 * Overlays are only visible on the timeline when their parent track has
 * `type: "graphics"` — the tracks route, list_overlays, and the client
 * preview all filter on that. Insertion code that trusts an arbitrary
 * `track_id` from the LLM has been bitten by this: the model sometimes
 * creates a track named "Infographics" with `type: "video"` (or reuses
 * some other track id it saw earlier), the insert succeeds, and the
 * overlays are silently invisible in every read path except the export.
 *
 * `resolveGraphicsTrack` validates the requested track and falls back to
 * an existing or newly-created graphics track when the requested one
 * would hide the overlay.
 */

import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";

export interface ResolveResult {
  trackId: string;
  /** True iff the supplied track_id was accepted as-is. */
  acceptedRequested: boolean;
  /** Present when we rerouted; explains why (for logs + LLM feedback). */
  reroutedReason?: string;
}

/**
 * Resolve which track an infographic overlay should be inserted on.
 *
 *  - `requestedTrackId` (optional): what the LLM passed as track_id.
 *  - If present and it points at a graphics track in this project, use it.
 *  - Otherwise, reuse the project's existing graphics track or create one.
 *
 * Never returns a non-graphics track id. Callers that used to take
 * `args.track_id` verbatim should go through this instead.
 */
export async function resolveGraphicsTrack(
  projectId: string,
  requestedTrackId?: string,
): Promise<ResolveResult> {
  if (requestedTrackId) {
    const [requested] = await db
      .select()
      .from(schema.tracks)
      .where(eq(schema.tracks.id, requestedTrackId));
    if (!requested) {
      const fallbackId = await ensureGraphicsTrack(projectId);
      return {
        trackId: fallbackId,
        acceptedRequested: false,
        reroutedReason: `requested track_id ${requestedTrackId} does not exist — routed to graphics track ${fallbackId} instead.`,
      };
    }
    if (requested.projectId !== projectId) {
      const fallbackId = await ensureGraphicsTrack(projectId);
      return {
        trackId: fallbackId,
        acceptedRequested: false,
        reroutedReason: `requested track ${requestedTrackId} belongs to a different project — routed to graphics track ${fallbackId} instead.`,
      };
    }
    if (requested.type !== "graphics") {
      const fallbackId = await ensureGraphicsTrack(projectId);
      return {
        trackId: fallbackId,
        acceptedRequested: false,
        reroutedReason: `requested track ${requestedTrackId} is type "${requested.type}", not "graphics" — overlays on non-graphics tracks are hidden in the preview. Routed to graphics track ${fallbackId} instead.`,
      };
    }
    return { trackId: requested.id, acceptedRequested: true };
  }

  const trackId = await ensureGraphicsTrack(projectId);
  return { trackId, acceptedRequested: true };
}

async function ensureGraphicsTrack(projectId: string): Promise<string> {
  const tracks = await db
    .select()
    .from(schema.tracks)
    .where(eq(schema.tracks.projectId, projectId));
  const existing = tracks.find((t) => t.type === "graphics");
  if (existing) return existing.id;

  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.tracks).values({
    id,
    projectId,
    name: "Graphics",
    type: "graphics",
    order: tracks.length,
    color: "#a855f7",
    createdAt: now,
    updatedAt: now,
  });
  return id;
}
