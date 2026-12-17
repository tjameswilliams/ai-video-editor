import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";

export interface AttachedStyleguideForPrompt {
  id: string;
  name: string;
  description: string | null;
  markdown: string;
  assets: Array<{
    id: string;
    role: string;
    label: string | null;
    url: string;
    fileName: string;
    mimeType: string | null;
  }>;
  animations: Array<{
    slug: string;
    name: string;
    description: string | null;
    componentHash: string;
    defaultDurationSeconds: number | null;
  }>;
}

/**
 * Load all styleguides attached to a project, with their markdown, brand assets,
 * and named animations, in the shape consumed by `getSystemPrompt` and
 * `list_infographic_components`. Returns [] when no styleguides are attached,
 * so the system prompt stays byte-identical to today's output.
 */
export async function loadAttachedStyleguides(projectId: string): Promise<AttachedStyleguideForPrompt[]> {
  const attached = await db.select({
    id: schema.styleguides.id,
    name: schema.styleguides.name,
    description: schema.styleguides.description,
    markdown: schema.styleguides.markdown,
  })
    .from(schema.projectStyleguides)
    .innerJoin(schema.styleguides, eq(schema.styleguides.id, schema.projectStyleguides.styleguideId))
    .where(eq(schema.projectStyleguides.projectId, projectId));

  if (attached.length === 0) return [];

  const result: AttachedStyleguideForPrompt[] = [];
  for (const sg of attached) {
    const [assets, animations] = await Promise.all([
      db.select().from(schema.styleguideAssets).where(eq(schema.styleguideAssets.styleguideId, sg.id)),
      db.select().from(schema.styleguideAnimations).where(eq(schema.styleguideAnimations.styleguideId, sg.id)),
    ]);
    result.push({
      id: sg.id,
      name: sg.name,
      description: sg.description,
      markdown: sg.markdown,
      assets: assets.map((a: typeof schema.styleguideAssets.$inferSelect) => ({
        id: a.id,
        role: a.role,
        label: a.label,
        url: `/api/uploads/${a.filePath}`,
        fileName: a.fileName,
        mimeType: a.mimeType,
      })),
      animations: animations.map((a: typeof schema.styleguideAnimations.$inferSelect) => ({
        slug: a.slug,
        name: a.name,
        description: a.description,
        componentHash: a.componentHash,
        defaultDurationSeconds: a.defaultDurationSeconds,
      })),
    });
  }
  return result;
}

/**
 * Render attached styleguides into a compact context block for a SUB-AGENT -
 * appended to a generation sub-agent's system prompt, or merged into an
 * infographic authoring brief. The orchestrator receives styleguides in its own
 * system prompt, but each sub-agent runs in a FRESH context and can't see any of
 * that, so it must be handed the same brand rules to produce on-style output.
 * Returns "" when nothing is attached (callers concatenate unconditionally).
 */
export function renderStyleguidesForSubAgent(styleguides: AttachedStyleguideForPrompt[]): string {
  if (!styleguides || styleguides.length === 0) return "";
  let out = `\n\nBRAND STYLEGUIDE${styleguides.length === 1 ? "" : "S"} - follow these for voice, visual style, colors, typography, and asset usage:`;
  for (const sg of styleguides) {
    out += `\n\n=== Styleguide: "${sg.name}" ===`;
    if (sg.description) out += `\n${sg.description}`;
    if (sg.markdown && sg.markdown.trim().length > 0) out += `\n\n${sg.markdown.trim()}`;
    if (sg.assets.length > 0) {
      out += `\n\nBRAND ASSETS (use these URLs when a brand element fits):`;
      for (const a of sg.assets) {
        const labelPart = a.label ? ` - ${a.label}` : "";
        out += `\n- [${a.role}] ${a.fileName}${labelPart} (${a.url})`;
      }
    }
    if (sg.animations.length > 0) {
      out += `\n\nNAMED ANIMATIONS: ${sg.animations.map((an) => `"${an.name}"`).join(", ")}`;
    }
  }
  return out;
}
