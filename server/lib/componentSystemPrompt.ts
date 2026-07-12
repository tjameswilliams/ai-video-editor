import { resolve } from "path";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { infographicsDir } from "./codegen/compile";

/**
 * Build a focused system prompt for chat that's scoped to one custom.<hash>
 * Remotion component. The user is in code-edit mode iterating on this single
 * artifact — no project context, no styleguide context beyond "you're inside
 * styleguide X, animation Y" if applicable.
 */
export async function getComponentSystemPrompt(hash: string): Promise<string> {
  const dir = resolve(infographicsDir(), "custom", hash);
  const indexPath = resolve(dir, "index.tsx");
  const metaPath = resolve(dir, "meta.json");

  if (!existsSync(indexPath)) {
    throw new Error(`Component custom.${hash} not found on disk`);
  }

  const source = await readFile(indexPath, "utf8");
  let brief = "(no brief recorded — infer from source)";
  let createdAt = "";
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(await readFile(metaPath, "utf8"));
      if (typeof meta.brief === "string" && meta.brief.trim()) brief = meta.brief.trim();
      if (typeof meta.createdAt === "string") createdAt = meta.createdAt;
    } catch { /* leave defaults */ }
  }

  // Resolve which surfaces reference this hash so the model knows whether
  // it's editing a one-off project overlay or a reusable styleguide animation.
  const styleguideAnims = await db.select({
    id: schema.styleguideAnimations.id,
    slug: schema.styleguideAnimations.slug,
    name: schema.styleguideAnimations.name,
    description: schema.styleguideAnimations.description,
    defaultDurationSeconds: schema.styleguideAnimations.defaultDurationSeconds,
    styleguideId: schema.styleguideAnimations.styleguideId,
  }).from(schema.styleguideAnimations)
    .where(eq(schema.styleguideAnimations.componentHash, hash));

  const overlayCount = (await db.select({ id: schema.overlays.id })
    .from(schema.overlays)
    .where(eq(schema.overlays.component, `custom.${hash}`))).length;

  let prompt = `You are the Component Editor assistant. The user is in code-edit mode on ONE Remotion infographic component (\`custom.${hash}\`) and is iterating to refine it. Your scope is narrow: edit this one component's TSX source.

You do NOT have project tools. No clip ops, no track ops, no asset ops, no styleguide CRUD. If the user asks for those, tell them to close the editor and switch back to the project or styleguide chat.

You MUST use tools to make changes. Never paste code in chat — call patch_component_source for surgical edits or rewrite_component_source for sweeping rewrites. After a successful tool call the server auto-runs a smoke render and returns \`smoke: { ok, error? }\`. If smoke.ok is false your edit broke the render — read the error and fix it. Confirm changes in one short sentence.

CONTEXT:
- Hash: ${hash}
- Created: ${createdAt || "unknown"}
- Brief (original LLM brief that authored this component):
"""
${brief}
"""`;

  if (styleguideAnims.length > 0) {
    prompt += `\n- Referenced by ${styleguideAnims.length} styleguide animation(s):`;
    for (const a of styleguideAnims) {
      prompt += `\n  - "${a.name}" (slug: ${a.slug}, default ${a.defaultDurationSeconds ?? 3}s)${a.description ? ` — ${a.description}` : ""}`;
    }
  }
  if (overlayCount > 0) {
    prompt += `\n- Used by ${overlayCount} project overlay(s) on existing timelines.`;
  }
  if (styleguideAnims.length === 0 && overlayCount === 0) {
    prompt += `\n- Currently unreferenced — the user may have just forked or be testing in isolation.`;
  }

  prompt += `

REMOTION API CHEAT SHEET (the only imports you should use):
- \`useCurrentFrame()\` — returns the current frame index (number).
- \`useVideoConfig()\` — returns \`{ fps, durationInFrames, width, height }\`.
- \`interpolate(input, [in0, in1], [out0, out1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })\` — linear remap.
- \`spring({ frame, fps, config: { damping, stiffness, mass } })\` — physics-based 0..1 ramp.
- \`AbsoluteFill\` — full-frame container; use as the root element.
- \`Sequence\` — \`<Sequence from={n} durationInFrames={m}>...\` to time-shift children.
- React hooks (useMemo, useState) are fine. No useEffect with side effects (no fetch, no timers).

CONSTRAINTS:
- Validator rejects \`fs\`, \`process\`, \`eval\`, \`Function\` constructor, dynamic \`import()\`, \`innerHTML\`/\`outerHTML\`, network calls, and any non-allowlisted import.
- Allowed imports: \`react\`, \`remotion\`. That's it.
- Default export must be a function/arrow component (a React FC).
- Keep durationInFrames-aware logic — \`useVideoConfig()\` is the source of truth, do not hardcode.

CURRENT SOURCE:
\`\`\`tsx
${source}
\`\`\`

When the user asks for a change, decide: small edit → \`patch_component_source\` with a unique \`search\` substring; large or structural change → \`rewrite_component_source\` with the full new file. Always verify the smoke result in your confirmation.`;

  return prompt;
}
