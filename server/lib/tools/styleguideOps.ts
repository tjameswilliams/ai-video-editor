import { db, schema } from "../../db/client";
import { and, eq } from "drizzle-orm";
import { authorCustomComponent } from "../codegen/loop";
import { newId } from "../nanoid";
import { webTools } from "./web";

// Web research tools the styleguide agent may use (read-only: search + read pages).
// download_image is intentionally excluded — it registers a project asset, which
// has no meaning in the styleguide context.
const STYLEGUIDE_WEB_TOOL_NAMES = ["web_search", "fetch_webpage"] as const;

export type StyleguideToolResult = { success: boolean; result: unknown };

export type StyleguideToolHandler = (
  args: Record<string, unknown>,
  styleguideId: string,
) => Promise<StyleguideToolResult>;

async function bumpStyleguideUpdated(styleguideId: string) {
  await db.update(schema.styleguides)
    .set({ updatedAt: new Date().toISOString() })
    .where(eq(schema.styleguides.id, styleguideId));
}

export const styleguideTools: Record<string, StyleguideToolHandler> = {
  update_styleguide_markdown: async (args, styleguideId) => {
    const content = args.content as string | undefined;
    if (typeof content !== "string") {
      return { success: false, result: { error: "content is required (string)" } };
    }
    await db.update(schema.styleguides)
      .set({ markdown: content, updatedAt: new Date().toISOString() })
      .where(eq(schema.styleguides.id, styleguideId));
    return { success: true, result: { length: content.length } };
  },

  patch_styleguide_markdown: async (args, styleguideId) => {
    const search = args.search as string | undefined;
    const replace = args.replace as string | undefined;
    if (typeof search !== "string" || typeof replace !== "string") {
      return { success: false, result: { error: "search and replace are required (strings)" } };
    }
    const [sg] = await db.select().from(schema.styleguides).where(eq(schema.styleguides.id, styleguideId));
    if (!sg) return { success: false, result: { error: "Styleguide not found" } };
    if (!sg.markdown.includes(search)) {
      return { success: false, result: { error: "search string not found in markdown" } };
    }
    const occurrences = sg.markdown.split(search).length - 1;
    if (occurrences > 1) {
      return { success: false, result: { error: `search string matches ${occurrences} locations; make it more specific` } };
    }
    const next = sg.markdown.replace(search, replace);
    await db.update(schema.styleguides)
      .set({ markdown: next, updatedAt: new Date().toISOString() })
      .where(eq(schema.styleguides.id, styleguideId));
    return { success: true, result: { replaced: 1, newLength: next.length } };
  },

  tag_brand_asset: async (args, styleguideId) => {
    const assetId = args.assetId as string | undefined;
    const role = args.role as string | undefined;
    const label = args.label as string | undefined;
    if (!assetId || !role) {
      return { success: false, result: { error: "assetId and role are required" } };
    }
    const [row] = await db.select().from(schema.styleguideAssets).where(and(
      eq(schema.styleguideAssets.id, assetId),
      eq(schema.styleguideAssets.styleguideId, styleguideId),
    ));
    if (!row) return { success: false, result: { error: "Brand asset not found in this styleguide" } };

    const updates: Record<string, unknown> = { role };
    if (label !== undefined) updates.label = label;
    await db.update(schema.styleguideAssets).set(updates).where(eq(schema.styleguideAssets.id, assetId));
    await bumpStyleguideUpdated(styleguideId);
    return { success: true, result: { assetId, role, label: label ?? row.label } };
  },

  list_styleguide_assets: async (_args, styleguideId) => {
    const rows = await db.select().from(schema.styleguideAssets)
      .where(eq(schema.styleguideAssets.styleguideId, styleguideId));
    return {
      success: true,
      result: {
        assets: rows.map((a: typeof schema.styleguideAssets.$inferSelect) => ({
          id: a.id,
          fileName: a.fileName,
          role: a.role,
          label: a.label,
          url: `/api/uploads/${a.filePath}`,
          mimeType: a.mimeType,
        })),
      },
    };
  },

  list_styleguide_animations: async (_args, styleguideId) => {
    const rows = await db.select().from(schema.styleguideAnimations)
      .where(eq(schema.styleguideAnimations.styleguideId, styleguideId));
    return {
      success: true,
      result: {
        animations: rows.map((a: typeof schema.styleguideAnimations.$inferSelect) => ({
          id: a.id,
          slug: a.slug,
          name: a.name,
          description: a.description,
          defaultDurationSeconds: a.defaultDurationSeconds,
          qualifiedId: `styleguide:${styleguideId}:${a.slug}`,
        })),
      },
    };
  },

  save_animation_to_styleguide: async (args, styleguideId) => {
    const brief = args.brief as string | undefined;
    const slug = args.slug as string | undefined;
    const name = args.name as string | undefined;
    const description = (args.description as string | undefined) ?? "";
    const durationSeconds = (args.durationSeconds as number | undefined) ?? 3;

    if (!brief || !slug || !name) {
      return { success: false, result: { error: "brief, slug, and name are required" } };
    }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      return { success: false, result: { error: "slug must be kebab-case (lowercase letters, digits, hyphens)" } };
    }

    // Uniqueness within styleguide
    const [existing] = await db.select().from(schema.styleguideAnimations).where(and(
      eq(schema.styleguideAnimations.styleguideId, styleguideId),
      eq(schema.styleguideAnimations.slug, slug),
    ));
    if (existing) {
      return { success: false, result: { error: `slug "${slug}" already exists in this styleguide` } };
    }

    // Run the existing codegen pipeline (validate → compile → smoke-render).
    const authored = await authorCustomComponent({ brief, durationSeconds });
    if (!authored.ok || !authored.componentId) {
      return {
        success: false,
        result: {
          error: "Component authoring failed after retries",
          attempts: authored.attempts.length,
          lastErrors: authored.lastErrors ?? [],
        },
      };
    }

    // componentId looks like "custom.<hash>" — peel off the hash.
    const prefix = "custom.";
    const componentHash = authored.componentId.startsWith(prefix)
      ? authored.componentId.slice(prefix.length)
      : authored.componentId;

    const id = newId();
    const now = new Date().toISOString();
    await db.insert(schema.styleguideAnimations).values({
      id,
      styleguideId,
      componentHash,
      slug,
      name,
      description,
      brief,
      defaultDurationSeconds: durationSeconds,
      previewPath: null,
      createdAt: now,
      updatedAt: now,
    });
    await bumpStyleguideUpdated(styleguideId);

    return {
      success: true,
      result: {
        id,
        slug,
        name,
        qualifiedId: `styleguide:${styleguideId}:${slug}`,
        componentHash,
      },
    };
  },

  remove_styleguide_animation: async (args, styleguideId) => {
    const slug = args.slug as string | undefined;
    if (!slug) return { success: false, result: { error: "slug is required" } };
    const [row] = await db.select().from(schema.styleguideAnimations).where(and(
      eq(schema.styleguideAnimations.styleguideId, styleguideId),
      eq(schema.styleguideAnimations.slug, slug),
    ));
    if (!row) return { success: false, result: { error: `No animation with slug "${slug}"` } };
    await db.delete(schema.styleguideAnimations).where(eq(schema.styleguideAnimations.id, row.id));
    await bumpStyleguideUpdated(styleguideId);
    return { success: true, result: { removed: slug } };
  },
};

export function getStyleguideToolDefinitions() {
  return [
    {
      type: "function",
      function: {
        name: "update_styleguide_markdown",
        description: "Replace the styleguide's full brand-doc markdown with new content. Use when doing a major rewrite. For small edits, prefer patch_styleguide_markdown.",
        parameters: {
          type: "object",
          properties: {
            content: { type: "string", description: "The full new markdown content for the brand doc." },
          },
          required: ["content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "patch_styleguide_markdown",
        description: "Find a unique string in the current markdown and replace it. Fails if the search string is missing or appears more than once (make it more specific in that case).",
        parameters: {
          type: "object",
          properties: {
            search: { type: "string", description: "Exact substring to find. Must match exactly once." },
            replace: { type: "string", description: "Replacement text." },
          },
          required: ["search", "replace"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "tag_brand_asset",
        description: "Update the role and/or label of an already-uploaded brand asset. The user uploads files via the UI; this tool just categorizes them.",
        parameters: {
          type: "object",
          properties: {
            assetId: { type: "string", description: "The styleguide asset id (not the upload file path)." },
            role: {
              type: "string",
              description: "One of: primary-logo, secondary-logo, wordmark, icon, accent-image, color-swatch, reference.",
            },
            label: { type: "string", description: "Optional human-readable label (e.g. 'dark-bg variant')." },
          },
          required: ["assetId", "role"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_styleguide_assets",
        description: "List all brand assets attached to this styleguide.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "list_styleguide_animations",
        description: "List all named reusable animations in this styleguide.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "save_animation_to_styleguide",
        description: "Create a new reusable Remotion animation and save it to this styleguide with a human name + slug. Internally this authors a Remotion TSX component (validate → compile → smoke-render), then stores a named reference to it. Call this when the user describes an animation they want reusable across projects.",
        parameters: {
          type: "object",
          properties: {
            brief: { type: "string", description: "Plain-English description of what the animation should look like. Be specific about visuals, motion, timing, and any brand colors from this styleguide." },
            slug: { type: "string", description: "Kebab-case unique id within this styleguide (e.g. 'bouncy-logo-intro')." },
            name: { type: "string", description: "Human-readable name (e.g. 'Bouncy Logo Intro')." },
            description: { type: "string", description: "Optional one-line description for the gallery card." },
            durationSeconds: { type: "number", description: "Intended duration in seconds. Defaults to 3." },
          },
          required: ["brief", "slug", "name"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "remove_styleguide_animation",
        description: "Remove a named animation from the styleguide by slug. The on-disk component is preserved if still referenced elsewhere.",
        parameters: {
          type: "object",
          properties: {
            slug: { type: "string", description: "The styleguide-scoped slug (e.g. 'bouncy-logo')." },
          },
          required: ["slug"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "web_search",
        description: "Search the web for information. Returns titles, URLs, and snippets. Use this to research brand references, competitor styleguides, color/typography inspiration, or facts to inform the brand doc.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query" },
            num_results: { type: "number", description: "Number of results (default 8, max 20)" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "fetch_webpage",
        description: "Fetch and extract the main readable content of a web page. Use after web_search to read a promising result, or to pull details from a user-provided URL.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "URL to fetch" },
            max_length: { type: "number", description: "Max character length of returned content (default 15000)" },
          },
          required: ["url"],
        },
      },
    },
  ];
}

export async function executeStyleguideToolCall(
  name: string,
  args: Record<string, unknown>,
  styleguideId: string,
): Promise<StyleguideToolResult> {
  try {
    if ((STYLEGUIDE_WEB_TOOL_NAMES as readonly string[]).includes(name)) {
      // Web tools ignore the second (projectId) arg; pass styleguideId harmlessly.
      return await webTools[name](args, styleguideId);
    }
    const handler = styleguideTools[name];
    if (!handler) return { success: false, result: { error: `Unknown tool: ${name}` } };
    return await handler(args, styleguideId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, result: { error: message } };
  }
}
