import {
  sourceExists,
  applyPatch,
  writeAndVerify,
  type WriteAndVerifyResult,
} from "./componentSourceCore";

export type ComponentToolResult = { success: boolean; result: unknown };

export type ComponentToolHandler = (
  args: Record<string, unknown>,
  hash: string,
) => Promise<ComponentToolResult>;

function toToolResult(
  res: Awaited<ReturnType<typeof writeAndVerify>>,
): ComponentToolResult {
  if (!res.ok) {
    return {
      success: false,
      result: { error: res.error, ...(res.errors ? { errors: res.errors } : {}) },
    };
  }
  const v: WriteAndVerifyResult = res.value;
  return {
    success: true,
    result: { ok: true, length: v.length, smoke: v.smoke },
  };
}

export const componentTools: Record<string, ComponentToolHandler> = {
  rewrite_component_source: async (args, hash) => {
    const source = args.source as string | undefined;
    if (typeof source !== "string" || !source.trim()) {
      return { success: false, result: { error: "source is required (non-empty string)" } };
    }
    if (!sourceExists(hash)) {
      return { success: false, result: { error: `component custom.${hash} not found on disk` } };
    }
    return toToolResult(await writeAndVerify(hash, source));
  },

  patch_component_source: async (args, hash) => {
    const search = args.search as string | undefined;
    const replace = args.replace as string | undefined;
    if (typeof search !== "string" || typeof replace !== "string") {
      return { success: false, result: { error: "search and replace are required (strings)" } };
    }
    if (!search.length) {
      return { success: false, result: { error: "search must be non-empty" } };
    }
    const patched = await applyPatch(hash, search, replace);
    if (!patched.ok) return { success: false, result: { error: patched.error } };
    return toToolResult(await writeAndVerify(hash, patched.value));
  },
};

export function getComponentToolDefinitions() {
  return [
    {
      type: "function",
      function: {
        name: "patch_component_source",
        description:
          "Find a unique substring in the current TSX source and replace it. Fails if the search " +
          "string is missing or appears more than once — make it more specific in that case. " +
          "Prefer this over rewrite for surgical changes; it's faster and minimizes accidental regressions. " +
          "On success the server validates, writes to disk, refreshes the registry, and runs a smoke render. " +
          "The result includes `smoke: { ok, error?, frame? }` — if smoke.ok is false, your edit broke the render.",
        parameters: {
          type: "object",
          properties: {
            search: {
              type: "string",
              description: "Exact substring to find in the current source. Must match exactly once.",
            },
            replace: {
              type: "string",
              description: "Replacement text.",
            },
          },
          required: ["search", "replace"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "rewrite_component_source",
        description:
          "Replace the entire TSX source of this Remotion component with new content. " +
          "Use for sweeping rewrites or restructures; for small targeted changes prefer patch_component_source. " +
          "The server validates (TS parse, default export, banned imports). On failure the result includes " +
          "`errors: string[]` — read them, don't retry blindly. On success a smoke render runs and the result " +
          "includes `smoke: { ok, error?, frame? }`.",
        parameters: {
          type: "object",
          properties: {
            source: {
              type: "string",
              description:
                "Full TSX file contents. Must start with imports, end with `export default`. No code fences, no commentary.",
            },
          },
          required: ["source"],
        },
      },
    },
  ];
}

export async function executeComponentToolCall(
  name: string,
  args: Record<string, unknown>,
  hash: string,
): Promise<ComponentToolResult> {
  const handler = componentTools[name];
  if (!handler) return { success: false, result: { error: `Unknown tool: ${name}` } };
  try {
    return await handler(args, hash);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, result: { error: message } };
  }
}
