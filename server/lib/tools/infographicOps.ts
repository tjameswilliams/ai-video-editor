/**
 * LLM tools for the Remotion-powered infographic system.
 *
 *   add_infographic                — pick a component + fill its props
 *   list_infographic_components    — discover what's available (+ Zod → JSON schema)
 *   suggest_annotation_position    — vision-LLM lookup of a target's coords
 *   annotate_item                  — one-call convenience: locate + add callout
 *
 * The legacy add_text_overlay / add_shape_overlay / add_image_overlay tools
 * remain (server/lib/tools/overlayOps.ts) but are deprecation-tagged in the
 * LLM's tool catalog — new LLM work should go through add_infographic.
 */

import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, and } from "drizzle-orm";
import { createHash } from "crypto";
import { resolve } from "path";
import { existsSync } from "fs";
import { newId } from "../nanoid";
import { getFilePath } from "../video";
import { extractFrameAtTime } from "../sceneDetection";
import { locateInFrame } from "../vision";
import { MANIFEST, SCHEMAS } from "../../../infographics/manifest";
import type { ComponentManifest } from "../../../infographics/manifest";
import { resolveGraphicsTrack } from "./graphicsTrack";

/* --------------------------------------------------------------------- */
/* helpers                                                                */
/* --------------------------------------------------------------------- */

function hashTarget(s: string): string {
  return createHash("sha256").update(s.trim().toLowerCase()).digest("hex");
}

/**
 * Turn a Zod schema into a JSON-schema-ish summary the LLM can reason about.
 * We keep it small and field-centric; the full Zod object lives server-side
 * where actual validation happens.
 */
function describeSchema(manifest: ComponentManifest): Record<string, unknown> {
  const shape = (manifest.propsSchema as unknown as { _def: { shape: () => Record<string, unknown> } })._def?.shape?.();
  if (!shape || typeof shape !== "object") {
    return { note: "schema introspection unavailable" };
  }

  const props: Record<string, unknown> = {};
  for (const [key, zt] of Object.entries(shape)) {
    props[key] = describeZodField(zt);
  }
  return props;
}

function describeZodField(zt: unknown): Record<string, unknown> {
  const t = zt as { _def?: { typeName?: string; values?: string[]; description?: string } };
  const name = t._def?.typeName;
  const out: Record<string, unknown> = {};
  if (t._def?.description) out.hint = t._def.description;
  switch (name) {
    case "ZodString":   out.type = "string"; break;
    case "ZodNumber":   out.type = "number"; break;
    case "ZodBoolean":  out.type = "boolean"; break;
    case "ZodEnum":     out.type = "enum"; out.values = t._def?.values; break;
    case "ZodArray":    out.type = "array"; break;
    case "ZodObject":   out.type = "object"; break;
    case "ZodDefault": {
      const inner = (t as unknown as { _def: { innerType: unknown; defaultValue: () => unknown } })._def;
      const nested = describeZodField(inner.innerType);
      return { ...nested, default: inner.defaultValue?.() };
    }
    case "ZodOptional": {
      const inner = (t as unknown as { _def: { innerType: unknown } })._def.innerType;
      return { ...describeZodField(inner), optional: true };
    }
    default:            out.type = name || "unknown"; break;
  }
  return out;
}

/* --------------------------------------------------------------------- */
/* tools                                                                  */
/* --------------------------------------------------------------------- */

export const infographicTools: Record<string, ToolHandler> = {
  /**
   * args = { component, props, timing: { start_time, end_time }, transform?: { x, y, width, height, rotation?, opacity? }, name? }
   * Flat aliases are also accepted (start_time, end_time, x, y, width, height at top level).
   */
  add_infographic: async (args, projectId) => {
    let component = args.component as string;
    if (!component) {
      return { success: false, result: "Missing 'component' (e.g. 'text.basic', 'callout.circle'). Call list_infographic_components to see available ids." };
    }

    // Resolve styleguide-qualified references (styleguide:<sgId>:<slug>) to
    // the underlying custom.<hash>. The alias is never stored in the DB —
    // overlays.component always holds the canonical id.
    let styleguideAlias: { styleguideId: string; slug: string; animationName: string } | null = null;
    if (component.startsWith("styleguide:")) {
      const parts = component.split(":");
      if (parts.length !== 3 || !parts[1] || !parts[2]) {
        return { success: false, result: `Malformed styleguide reference '${component}'. Expected format: styleguide:<styleguideId>:<slug>` };
      }
      const [, sgId, slug] = parts;
      // Must be attached to this project (security)
      const [attached] = await db.select().from(schema.projectStyleguides).where(and(
        eq(schema.projectStyleguides.projectId, projectId),
        eq(schema.projectStyleguides.styleguideId, sgId),
      ));
      if (!attached) {
        return { success: false, result: `Styleguide '${sgId}' is not attached to this project. Attach it from the project header, or call list_infographic_components to see attached animations.` };
      }
      const [anim] = await db.select().from(schema.styleguideAnimations).where(and(
        eq(schema.styleguideAnimations.styleguideId, sgId),
        eq(schema.styleguideAnimations.slug, slug),
      ));
      if (!anim) {
        return { success: false, result: `No animation with slug '${slug}' in styleguide '${sgId}'.` };
      }
      component = `custom.${anim.componentHash}`;
      styleguideAlias = { styleguideId: sgId, slug, animationName: anim.name };
    }

    // Custom components don't live in MANIFEST — they have no props schema
    // and are identified by their hash. Use a minimal passthrough for them.
    const isCustom = component.startsWith("custom.");
    const manifest = isCustom ? null : MANIFEST[component];
    const schema_ = isCustom ? null : SCHEMAS[component as keyof typeof SCHEMAS];
    if (!isCustom && (!manifest || !schema_)) {
      const ids = Object.keys(MANIFEST).join(", ");
      return { success: false, result: `Unknown component '${component}'. Available: ${ids}.` };
    }

    // Validate props against the component's Zod schema. On failure, return a
    // structured message listing missing/invalid fields so the LLM can retry.
    // Custom components carry no props in the overlay row (the component is
    // hard-coded in its generated TSX), so we skip validation for them.
    const rawProps = (args.props as Record<string, unknown>) ?? {};
    let validatedProps: Record<string, unknown> = rawProps;
    if (schema_ && manifest) {
      const parsed = schema_.safeParse(rawProps);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) =>
          `${i.path.join(".") || "(root)"}: ${i.message}`,
        );
        return {
          success: false,
          result: `Invalid props for component '${component}': ${issues.join("; ")}. Expected shape: ${JSON.stringify(describeSchema(manifest))}`,
        };
      }
      validatedProps = parsed.data;
    }

    const timing = (args.timing as Record<string, number> | undefined) ?? {};
    const transform = (args.transform as Record<string, number> | undefined) ?? {};
    const pick = (flat: string, nested?: number): number | undefined => {
      const a = args[flat];
      return typeof a === "number" ? a : nested;
    };

    const defaultDuration = manifest?.defaultDuration ?? 3;
    const startTime = pick("start_time", timing.start_time) ?? 0;
    const endTime = pick("end_time", timing.end_time) ?? startTime + defaultDuration;
    const recW = manifest?.recommendedSize?.width ?? 60;
    const recH = manifest?.recommendedSize?.height ?? 40;
    const x = pick("x", transform.x) ?? 50;
    const y = pick("y", transform.y) ?? 50;
    const width = pick("width", transform.width) ?? recW;
    const height = pick("height", transform.height) ?? recH;
    const rotation = pick("rotation", transform.rotation) ?? 0;
    const opacity = pick("opacity", transform.opacity) ?? 1;

    // Map component id → legacy `type` so read paths that still look at `type`
    // keep working. Phase 5 can collapse this since the whole registry is
    // indexed on `component`. Custom components use "graphic" as their legacy
    // type (they're neither text/shape/image).
    const legacyType = isCustom ? "graphic" : componentToLegacyType(component);

    const { trackId, acceptedRequested, reroutedReason } =
      await resolveGraphicsTrack(
        projectId,
        args.track_id as string | undefined,
      );
    if (!acceptedRequested && reroutedReason) {
      console.warn(`[add_infographic] ${reroutedReason}`);
    }
    const id = newId();
    const now = new Date().toISOString();

    // Assign a monotonically-increasing z-order so later adds always stack on
    // top of earlier ones. Overlays without explicit order all fell on 0 and
    // stacked non-deterministically; this keeps preview + export consistent.
    const explicitOrder = args.order as number | undefined;
    const existing = await db.select().from(schema.overlays)
      .where(eq(schema.overlays.trackId, trackId));
    const nextOrder =
      typeof explicitOrder === "number"
        ? explicitOrder
        : (existing.reduce((m, o) => Math.max(m, o.order ?? 0), 0) + 1);

    const resolvedName = (args.name as string)
      || (styleguideAlias ? styleguideAlias.animationName : manifest?.name)
      || "Custom animation";

    await db.insert(schema.overlays).values({
      id,
      trackId,
      type: legacyType,
      component,
      schemaVersion: 1,
      name: resolvedName,
      startTime,
      endTime,
      x, y, width, height, rotation, opacity,
      properties: JSON.stringify(validatedProps),
      enterAnimation: (args.enter_animation as string) || "none",
      exitAnimation: (args.exit_animation as string) || "none",
      enterDuration: (args.enter_duration as number) ?? 0.5,
      exitDuration: (args.exit_duration as number) ?? 0.5,
      order: nextOrder,
      createdAt: now,
      updatedAt: now,
    });

    return {
      success: true,
      result: {
        overlayId: id,
        trackId,
        component,
        order: nextOrder,
        ...(styleguideAlias ? { resolvedFromStyleguide: styleguideAlias } : {}),
        ...(reroutedReason ? { rerouted: reroutedReason } : {}),
      },
    };
  },

  list_infographic_components: async (args, projectId) => {
    const category = args.category as string | undefined;
    const out: Array<Record<string, unknown>> = Object.values(MANIFEST)
      .filter((m) => !category || m.category === category)
      .map((m) => ({
        id: m.id,
        name: m.name,
        category: m.category,
        description: m.description,
        defaultDuration: m.defaultDuration,
        recommendedSize: m.recommendedSize,
        supportsVideoInteraction: m.supportsVideoInteraction,
        exampleProps: m.exampleProps,
        props: describeSchema(m),
      }));

    // Merge in named animations from styleguides attached to this project.
    // They appear under category "styleguide" and are addressed via qualified
    // ids (styleguide:<sgId>:<slug>) which add_infographic resolves to the
    // underlying custom.<hash> at insert time.
    if ((!category || category === "styleguide") && projectId) {
      const attached = await db.select({ sgId: schema.projectStyleguides.styleguideId, sgName: schema.styleguides.name })
        .from(schema.projectStyleguides)
        .innerJoin(schema.styleguides, eq(schema.styleguides.id, schema.projectStyleguides.styleguideId))
        .where(eq(schema.projectStyleguides.projectId, projectId));
      for (const { sgId, sgName } of attached) {
        const anims = await db.select().from(schema.styleguideAnimations).where(eq(schema.styleguideAnimations.styleguideId, sgId));
        for (const a of anims as Array<typeof schema.styleguideAnimations.$inferSelect>) {
          out.push({
            id: `styleguide:${sgId}:${a.slug}`,
            name: a.name,
            category: "styleguide",
            description: `${a.description ?? ""}${a.description ? " " : ""}(from styleguide "${sgName}")`.trim(),
            defaultDuration: a.defaultDurationSeconds ?? 3,
            recommendedSize: { width: 60, height: 40 },
            supportsVideoInteraction: false,
            exampleProps: {},
            props: { note: "Pre-authored reusable animation — no props required." },
            styleguide: { id: sgId, name: sgName, slug: a.slug, componentHash: a.componentHash },
          });
        }
      }
    }

    return { success: true, result: out };
  },

  suggest_annotation_position: async (args) => {
    const clipId = args.clip_id as string;
    const time = (args.time_in_clip as number) ?? (args.time as number);
    const target = args.target_description as string;

    if (!clipId || typeof time !== "number" || !target) {
      return {
        success: false,
        result: "Required: clip_id, time_in_clip (seconds), target_description.",
      };
    }

    // Cache hit?
    const targetHash = hashTarget(target);
    const cacheHits = await db
      .select()
      .from(schema.annotationSuggestions)
      .where(eq(schema.annotationSuggestions.clipId, clipId));
    const hit = cacheHits.find(
      (r) => r.targetHash === targetHash && Math.abs(r.time - time) < 0.05,
    );
    if (hit) {
      return {
        success: true,
        result: {
          x: hit.x, y: hit.y, width: hit.width, height: hit.height,
          confidence: hit.confidence,
          reasoning: hit.reasoning,
          cached: true,
        },
      };
    }

    // Resolve the clip file and extract a frame at the requested time.
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: `Clip not found: ${clipId}` };

    const srcPath = getFilePath(clip.filePath);
    if (!existsSync(srcPath)) {
      return { success: false, result: `Clip source file missing: ${clip.filePath}` };
    }

    const framesDir = resolve(getFilePath(".annotations"), clipId);
    // mkdir via getFilePath side effect on first call; fall through to a direct mkdir if needed.
    const { mkdirSync } = await import("fs");
    mkdirSync(framesDir, { recursive: true });
    const framePath = resolve(framesDir, `t_${time.toFixed(3).replace(".", "_")}.jpg`);
    const extract = await extractFrameAtTime(srcPath, time, framePath);
    if (!extract.success) {
      return { success: false, result: `Frame extraction failed: ${extract.error || "unknown"}` };
    }

    const bbox = await locateInFrame(framePath, target, {
      width: clip.width || 0,
      height: clip.height || 0,
    });

    // Cache
    const nowIso = new Date().toISOString();
    await db.insert(schema.annotationSuggestions).values({
      id: newId(),
      clipId,
      time,
      targetHash,
      targetDescription: target,
      x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height,
      confidence: bbox.confidence,
      reasoning: bbox.reasoning,
      createdAt: nowIso,
    });

    return { success: true, result: { ...bbox, cached: false } };
  },

  /**
   * Convenience: locate a target in a frame, then add a callout over it.
   * Emits no extra chat artifacts — the two underlying tool calls are what
   * the LLM actually invoked; this is a single round-trip for the simple
   * "circle the X" path.
   */
  annotate_item: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const time = (args.time as number) ?? (args.time_in_clip as number);
    const target = args.description as string;
    const annotationType = (args.annotation_type as string) || "callout.circle";

    const locate = await infographicTools.suggest_annotation_position(
      { clip_id: clipId, time_in_clip: time, target_description: target },
      projectId,
      undoContext,
    );
    if (!locate.success) return locate;
    const bbox = locate.result as { x: number; y: number; width: number; height: number; confidence: string };

    // Where on the timeline does this go? Clips store `offset`; if the clip
    // starts at offset=5 and we want to highlight at t=2 inside the clip, the
    // overlay's timeline start is offset + time.
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: `Clip not found: ${clipId}` };

    const timelineTime = (clip.offset ?? 0) + (time - (clip.trimStart ?? 0));
    const duration = (args.duration_seconds as number) ?? 3;

    // Inflate the bbox a bit so a highlight reads comfortably around the item.
    const pad = 4;
    const w = Math.min(100, bbox.width + pad * 2);
    const h = Math.min(100, bbox.height + pad * 2);

    // Phase 3 target set: callout.circle is Phase 4 work, so for now we fall
    // back to shape.circle if callout.circle isn't registered yet. The LLM
    // sees a consistent API either way.
    const componentId = MANIFEST[annotationType] ? annotationType : "shape.circle";
    const defaultProps = componentId === "shape.circle"
      ? { fillColor: "transparent", strokeColor: "#ff3b30", strokeWidth: 6 }
      : {};

    return infographicTools.add_infographic(
      {
        component: componentId,
        props: { ...defaultProps, ...((args.props as Record<string, unknown>) || {}) },
        start_time: timelineTime,
        end_time: timelineTime + duration,
        x: bbox.x,
        y: bbox.y,
        width: w,
        height: h,
        enter_animation: "fadeIn",
        exit_animation: "fadeOut",
        enter_duration: 0.3,
        exit_duration: 0.3,
        name: `Annotation: ${target}`,
      },
      projectId,
      undoContext,
    );
  },
};

function componentToLegacyType(componentId: string): "text" | "shape" | "image" {
  if (componentId.startsWith("text.")) return "text";
  if (componentId.startsWith("image.")) return "image";
  if (componentId.startsWith("shape.")) return "shape";
  // Annotations/charts/etc. — store as "shape" for now so old viewers that key
  // off `type` at least render a box rather than crashing.
  return "shape";
}
