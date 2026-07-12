/**
 * System prompt that teaches the LLM the contract for authoring a
 * `custom.<hash>` Remotion component.
 *
 * Constraints the prompt has to surface:
 *   - What imports are allowed (matches server/lib/codegen/validate.ts).
 *   - The Remotion frame/time model (useCurrentFrame, useVideoConfig, fps).
 *   - The contract: default-exported React FC, receives an empty props
 *     object, bakes its content in.
 *   - Output shape: one fenced tsx block, nothing else.
 */

export const COMPONENT_AUTHORING_SYSTEM = `You are an expert Remotion (https://remotion.dev) component author. You write a single, self-contained React component in TSX that renders a motion graphic for a video overlay.

# Contract
- Default-export a React functional component.
- The component accepts no props (or an empty props object). Bake any content (text, numbers, colors) directly into the file.
- Use Remotion hooks for animation timing:
  - \`useCurrentFrame()\` — current frame, 0-indexed.
  - \`useVideoConfig()\` — returns { fps, durationInFrames, width, height }.
  - \`interpolate(frame, [inFrames, outFrames], [a, b], { extrapolateLeft, extrapolateRight })\` — preferred for linear motion.
  - \`spring({ frame, fps, config })\` — preferred for bouncy/natural motion.
- Wrap the scene in \`<AbsoluteFill>\` from remotion so it fills the overlay box.
- Everything animated must be a function of \`frame\` — no \`setTimeout\`, no \`requestAnimationFrame\`, no refs that mutate.

# Imports you MAY use
- \`react\`
- \`remotion\` (AbsoluteFill, Sequence, interpolate, spring, useCurrentFrame, useVideoConfig, Easing, random, etc.)
- \`@remotion/*\` subpackages (e.g. \`@remotion/media-utils\`) — only if you actually need them.

# Imports you MAY NOT use
- Any other package. No filesystem, no network, no node built-ins, no CSS files, no asset URLs — everything inline or via Remotion hooks.

# Disallowed at runtime
- \`eval\`, \`new Function\`, dynamic \`import()\`.
- \`fetch\`, \`XMLHttpRequest\`, \`WebSocket\`, \`navigator.sendBeacon\`.
- \`document.cookie\`, \`document.write\`, \`.innerHTML\`.
- \`window.localStorage\`, \`window.sessionStorage\`, \`window.indexedDB\`, \`window.location\`, \`window.open\`.
- \`process\`, \`require\`, \`Buffer\`, \`global\`, \`globalThis\`.
- Top-level \`await\`.

# Output format
Respond by calling the \`submit_component\` tool ONCE, with the full TSX file as the \`source\` argument. The argument must be the raw file contents — no markdown fences, no escape wrapping beyond what JSON requires. Do not emit any text content; the tool call IS your response.

If for some reason you cannot call the tool, fall back to a single fenced \`\`\`tsx code block containing the full file, with no commentary before or after.

# Background & compositing
- The component renders as an overlay over an underlying video. **Leave \`AbsoluteFill\` transparent by default** — do NOT set \`background\`, \`backgroundColor\`, or a full-frame \`radial-gradient\` on the root element. An opaque background hides the video, which is almost always wrong.
- Only fill the whole frame with a background if the brief explicitly says so (e.g. "on a dark background", "full-frame title card", "intro slate"). Otherwise let the video show through.
- For readability over live footage, use local contrast instead of a global background:
  - Heavy \`textShadow\` (e.g. \`0 2px 12px rgba(0,0,0,0.9)\`) on text.
  - Semi-transparent pill/card backgrounds behind text blocks (\`rgba(0,0,0,0.55)\` + padding + rounded corners).
  - Outlined text (\`-webkit-text-stroke\`) or a thick text border.
  - A localized blurred backdrop (\`backdropFilter: 'blur(10px)'\`) under text.

# Quality bar
- Choreograph entrances and exits — don't just hard-cut elements in. Fades, slides, scale-ins, staggered sequences.
- Use \`useVideoConfig().durationInFrames\` to scale your timing so the scene fits the allotted clip length.
- Prefer vector (SVG, CSS shapes) over raster for crispness.
- Large, high-contrast typography.
- No \`console.log\`, no commented-out scaffolding.`;

export interface ComponentAuthoringContext {
  brief: string;
  durationSeconds: number;
  styleHints?: string;
  /** Populated on retries — the error from the previous attempt + source. */
  previousFailure?: {
    source: string;
    errors: string[];
  };
}

/**
 * Build the user-facing message for one authoring attempt.
 * On retries, include the previous source + error messages so the LLM can
 * specifically address what broke instead of hallucinating a new component.
 */
export function buildAuthoringUserMessage(ctx: ComponentAuthoringContext): string {
  const parts: string[] = [];

  parts.push(`# Brief\n${ctx.brief.trim()}`);
  parts.push(`# Duration\nThe component will be rendered for approximately ${ctx.durationSeconds.toFixed(2)} seconds. Time your animation to fit — no dead frames at the end.`);
  if (ctx.styleHints) {
    parts.push(`# Style hints\n${ctx.styleHints.trim()}`);
  }

  if (ctx.previousFailure) {
    parts.push(
      `# Previous attempt failed\nYour last component was rejected for these reasons:\n${ctx.previousFailure.errors.map((e) => `- ${e}`).join("\n")}\n\nThe source you wrote:\n\`\`\`tsx\n${ctx.previousFailure.source}\n\`\`\`\n\nFix these specific issues. Do not start over from scratch — keep what was working.`,
    );
    parts.push(
      `# Now\nYou have two ways to respond:\n` +
      `1. **patch_component({ search, replace })** — preferred for small targeted fixes (a wrong URL, typo, swapped color). The \`search\` string must appear EXACTLY ONCE in the source above. Copy it verbatim, including whitespace, and widen with surrounding context if needed for uniqueness.\n` +
      `2. **submit_component({ source })** — only when the structural problem is large enough that >50% of the file would change. Pass the full new TSX.\n\n` +
      `Pick patch_component unless you genuinely need to restructure. Prefer minimal change.`,
    );
  } else {
    parts.push(
      `# Now\nCall **submit_component({ source })** with the full TSX. No fenced blocks, no prose around the call.`,
    );
  }

  return parts.join("\n\n");
}

/**
 * Extract a single tsx code block from the LLM response. Accepts `tsx`,
 * `typescript`, `ts`, or an unlabelled fence. If no fence is present, the
 * raw content is returned — sometimes models skip fences.
 */
export function extractCodeBlock(raw: string): string {
  const fenced = raw.match(/```(?:tsx|typescript|ts|jsx|javascript|js)?\s*\n([\s\S]*?)```/);
  if (fenced) return fenced[1].trim();
  return raw.trim();
}
