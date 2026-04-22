/**
 * Backfill the new `overlays.component` column on rows created before the
 * Remotion overlay system landed. Maps legacy `type`+`properties.shape` to
 * the new component id. Idempotent — rows that already have `component` set
 * are untouched.
 *
 * Runs once on server startup after drizzle migrations apply.
 */

export function inferComponentId(
  type: string,
  propertiesJson: string | null,
): string | null {
  let props: Record<string, unknown> = {};
  try {
    props = propertiesJson ? JSON.parse(propertiesJson) : {};
  } catch {
    props = {};
  }

  if (type === "text") return "text.basic";
  if (type === "image") return "image.basic";
  if (type === "shape") {
    return props.shape === "circle" ? "shape.circle" : "shape.rect";
  }
  return null;
}

export async function backfillOverlayComponents(): Promise<{ scanned: number; updated: number }> {
  // Lazy-load DB so importers that just want inferComponentId (tests, etc.)
  // don't trigger the migrator as a side effect.
  const { db } = await import("../db/client");
  const { overlays } = await import("../db/schema");
  const { eq, isNull } = await import("drizzle-orm");

  const rows = db.select().from(overlays).where(isNull(overlays.component)).all();
  let updated = 0;
  for (const row of rows) {
    const id = inferComponentId(row.type, row.properties);
    if (!id) continue;
    db.update(overlays)
      .set({ component: id, schemaVersion: 1 })
      .where(eq(overlays.id, row.id))
      .run();
    updated++;
  }
  return { scanned: rows.length, updated };
}
