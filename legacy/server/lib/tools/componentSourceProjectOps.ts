/**
 * Project-chat-scoped variants of the component-editor's source tools. The
 * per-component code-editor route binds `hash` from the URL; the project chat
 * has no such binding, so each tool here takes a `component_id` argument
 * (e.g. "custom.a1b2c3" - exactly the form returned by list_overlays).
 *
 * Source edits are content-addressed: writing to `custom.<hash>` updates every
 * overlay backed by that hash. We surface `affectedOverlays` (count within the
 * current project) so the model knows the blast radius.
 */

import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, and } from "drizzle-orm";
import {
  sourceExists,
  readSource,
  applyPatch,
  writeAndVerify,
  type WriteAndVerifyResult,
} from "./componentSourceCore";

const HASH_RE = /^[a-f0-9]{8,64}$/i;

function parseComponentId(raw: unknown): { ok: true; hash: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "component_id is required (e.g. 'custom.a1b2c3' from list_overlays)" };
  }
  const id = raw.trim();
  if (!id.startsWith("custom.")) {
    return {
      ok: false,
      error:
        "source-editing only applies to custom.<hash> components - built-in templates and styleguide animations are not editable this way",
    };
  }
  const hash = id.slice("custom.".length);
  if (!HASH_RE.test(hash)) {
    return { ok: false, error: `invalid component_id '${id}' - expected 'custom.<hex-hash>'` };
  }
  return { ok: true, hash };
}

async function countAffectedOverlays(projectId: string, componentId: string): Promise<number> {
  const rows = await db
    .select({ id: schema.overlays.id })
    .from(schema.overlays)
    .innerJoin(schema.tracks, eq(schema.overlays.trackId, schema.tracks.id))
    .where(
      and(
        eq(schema.tracks.projectId, projectId),
        eq(schema.overlays.component, componentId),
      ),
    );
  return rows.length;
}

function formatWriteResult(
  res: Awaited<ReturnType<typeof writeAndVerify>>,
  affectedOverlays: number,
) {
  if (!res.ok) {
    return {
      success: false as const,
      result: {
        error: res.error,
        ...(res.errors ? { errors: res.errors } : {}),
        affectedOverlays,
      },
    };
  }
  const v: WriteAndVerifyResult = res.value;
  return {
    success: true as const,
    result: { ok: true, length: v.length, smoke: v.smoke, affectedOverlays },
  };
}

export const componentSourceProjectTools: Record<string, ToolHandler> = {
  read_component_source: async (args, projectId) => {
    const parsed = parseComponentId(args.component_id);
    if (!parsed.ok) return { success: false, result: parsed.error };
    const { hash } = parsed;
    if (!sourceExists(hash)) {
      return {
        success: false,
        result: `component custom.${hash} not found on disk`,
      };
    }
    const read = await readSource(hash);
    if (!read.ok) return { success: false, result: read.error };
    const affectedOverlays = await countAffectedOverlays(projectId, `custom.${hash}`);
    return {
      success: true,
      result: {
        component_id: `custom.${hash}`,
        source: read.value.source,
        brief: read.value.brief,
        length: read.value.length,
        affectedOverlays,
      },
    };
  },

  patch_component_source: async (args, projectId) => {
    const parsed = parseComponentId(args.component_id);
    if (!parsed.ok) return { success: false, result: parsed.error };
    const { hash } = parsed;

    const search = args.search;
    const replace = args.replace;
    if (typeof search !== "string" || typeof replace !== "string") {
      return { success: false, result: "search and replace are required (strings)" };
    }
    if (!search.length) {
      return { success: false, result: "search must be non-empty" };
    }

    const patched = await applyPatch(hash, search, replace);
    if (!patched.ok) {
      const affectedOverlays = await countAffectedOverlays(projectId, `custom.${hash}`);
      return { success: false, result: { error: patched.error, affectedOverlays } };
    }
    const affectedOverlays = await countAffectedOverlays(projectId, `custom.${hash}`);
    return formatWriteResult(await writeAndVerify(hash, patched.value), affectedOverlays);
  },

  rewrite_component_source: async (args, projectId) => {
    const parsed = parseComponentId(args.component_id);
    if (!parsed.ok) return { success: false, result: parsed.error };
    const { hash } = parsed;

    const source = args.source;
    if (typeof source !== "string" || !source.trim()) {
      return { success: false, result: "source is required (non-empty string)" };
    }
    if (!sourceExists(hash)) {
      return { success: false, result: `component custom.${hash} not found on disk` };
    }
    const affectedOverlays = await countAffectedOverlays(projectId, `custom.${hash}`);
    return formatWriteResult(await writeAndVerify(hash, source), affectedOverlays);
  },
};
