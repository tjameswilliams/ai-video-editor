/**
 * Graph inspection for the mapping agent, plus a client for ComfyUI's
 * `/object_info` node schemas.
 *
 * The `/object_info` half is the important part. A ComfyUI server publishes the
 * authoritative input spec for every installed node class: real input names,
 * types, defaults, min/max, enum members, and — decisively for this feature —
 * the node author's own required/optional split. That last one is exactly the
 * distinction the class-name heuristics could never recover. When the server is
 * reachable, the mapping agent stops guessing whether `ref_audios` is optional
 * and simply reads the answer.
 *
 * Everything degrades: with no server we fall back to graph-only inspection,
 * which is still strictly better than the old heuristics because the agent can
 * follow links and read titles in context.
 */

import { normalizeBaseUrl } from "./comfyuiClient";

type GraphNode = {
  class_type?: string;
  inputs?: Record<string, unknown>;
  _meta?: { title?: string };
};
export type Graph = Record<string, GraphNode>;

function isLink(v: unknown): v is [string, number] {
  return Array.isArray(v) && typeof v[0] === "string";
}

/** Long baked-in prompts blow the agent's context; it only needs the shape. */
function truncate(value: unknown, max = 160): unknown {
  if (typeof value !== "string") return value;
  return value.length <= max ? value : `${value.slice(0, max)}… (${value.length} chars)`;
}

export function parseGraph(workflowJson: string): Graph {
  return JSON.parse(workflowJson) as Graph;
}

export interface NodeDigest {
  id: string;
  classType: string;
  title: string;
  /** Literal (settable) inputs — the only ones a field can target. */
  literals: Record<string, unknown>;
  /** input name → upstream "nodeId:slot". */
  links: Record<string, string>;
  /** Nodes consuming this one, as "nodeId.inputName". */
  consumers: string[];
}

/**
 * A compact whole-graph view. Includes the consumer edges because "what reads
 * this primitive" is how you tell a duration knob from a decorative one — node
 * 132 in the MiniMax graph is only meaningful once you see it feeds the math
 * expression that produces the latent length.
 */
export function buildGraphDigest(workflowJson: string): { nodes: NodeDigest[]; summary: string } {
  const graph = parseGraph(workflowJson);
  const consumers = new Map<string, string[]>();

  for (const [nodeId, node] of Object.entries(graph)) {
    for (const [input, value] of Object.entries(node?.inputs ?? {})) {
      if (!isLink(value)) continue;
      const list = consumers.get(value[0]) ?? [];
      list.push(`${nodeId}.${input}`);
      consumers.set(value[0], list);
    }
  }

  const nodes: NodeDigest[] = [];
  for (const [nodeId, node] of Object.entries(graph)) {
    const literals: Record<string, unknown> = {};
    const links: Record<string, string> = {};
    for (const [input, value] of Object.entries(node?.inputs ?? {})) {
      if (isLink(value)) links[input] = `${value[0]}:${value[1]}`;
      else literals[input] = truncate(value);
    }
    nodes.push({
      id: nodeId,
      classType: node?.class_type ?? "unknown",
      title: node?._meta?.title ?? "",
      literals,
      links,
      consumers: consumers.get(nodeId) ?? [],
    });
  }

  nodes.sort((a, b) => Number(a.id) - Number(b.id));

  const terminal = nodes.filter((n) => n.consumers.length === 0);
  const summary =
    `${nodes.length} nodes. Terminal (output) nodes: ${terminal.map((n) => `${n.id} (${n.classType})`).join(", ") || "none"}.`;

  return { nodes, summary };
}

/** Full detail for one node, links resolved to the upstream node's identity. */
export function inspectNode(workflowJson: string, nodeId: string): Record<string, unknown> | null {
  const graph = parseGraph(workflowJson);
  const node = graph[nodeId];
  if (!node) return null;

  const inputs: Record<string, unknown> = {};
  for (const [input, value] of Object.entries(node.inputs ?? {})) {
    if (isLink(value)) {
      const upstream = graph[value[0]];
      inputs[input] = {
        kind: "link",
        from: `${value[0]}:${value[1]}`,
        fromClass: upstream?.class_type ?? "unknown",
        fromTitle: upstream?._meta?.title ?? "",
        // The literals on the upstream node are the real targets when this
        // input is what the user thinks of as "the prompt" / "the duration".
        fromLiterals: Object.fromEntries(
          Object.entries(upstream?.inputs ?? {})
            .filter(([, v]) => !isLink(v))
            .map(([k, v]) => [k, truncate(v)]),
        ),
      };
    } else {
      inputs[input] = { kind: "literal", value: truncate(value, 400), targetable: true };
    }
  }

  const consumers: string[] = [];
  for (const [otherId, other] of Object.entries(graph)) {
    for (const [input, value] of Object.entries(other?.inputs ?? {})) {
      if (isLink(value) && value[0] === nodeId) consumers.push(`${otherId}.${input}`);
    }
  }

  return {
    id: nodeId,
    classType: node.class_type ?? "unknown",
    title: node._meta?.title ?? "",
    inputs,
    consumedBy: consumers,
  };
}

/** Substring search over node id, class name, title, and literal input names. */
export function findNodes(workflowJson: string, query: string): NodeDigest[] {
  const { nodes } = buildGraphDigest(workflowJson);
  const q = query.toLowerCase().trim();
  if (!q) return nodes;
  return nodes.filter((n) =>
    n.id === q ||
    n.classType.toLowerCase().includes(q) ||
    n.title.toLowerCase().includes(q) ||
    Object.keys(n.literals).some((k) => k.toLowerCase().includes(q)) ||
    Object.values(n.literals).some((v) => typeof v === "string" && v.toLowerCase().includes(q)),
  );
}

// --- ComfyUI /object_info ---

export interface NodeInputSpec {
  name: string;
  type: string;
  required: boolean;
  default?: unknown;
  min?: number;
  max?: number;
  enumValues?: string[];
  tooltip?: string;
}

export interface NodeSchema {
  classType: string;
  displayName?: string;
  description?: string;
  inputs: NodeInputSpec[];
}

// Per-process cache. Node schemas only change when ComfyUI restarts with new
// custom nodes, and a mapping session may ask about the same class repeatedly.
const schemaCache = new Map<string, NodeSchema | null>();

// Model/checkpoint lists run to hundreds of entries; keep the head so the agent
// sees the shape without spending its context on the tail.
function summarizeEnum(members: unknown[]): string[] {
  const out = members.slice(0, 25).map((v) => String(v));
  if (members.length > 25) out.push(`…${members.length - 25} more`);
  return out;
}

function parseInputSpec(name: string, raw: unknown, required: boolean): NodeInputSpec {
  // ComfyUI shape: [type, config?]. `type` is a type name ("STRING", "INT",
  // "IMAGE"), or a combo — which has TWO encodings in the wild: older builds
  // inline the members as a bare array in slot 0, newer ones emit the literal
  // string "COMBO" and move the members to `config.options`. Handle both, or
  // enum fields silently lose their members on one half of ComfyUI versions.
  const tuple = Array.isArray(raw) ? raw : [raw];
  const typeSpec = tuple[0];
  const config = (tuple[1] ?? {}) as Record<string, unknown>;

  const spec: NodeInputSpec = {
    name,
    type: Array.isArray(typeSpec) ? "COMBO" : String(typeSpec),
    required,
  };
  if (Array.isArray(typeSpec)) {
    spec.enumValues = summarizeEnum(typeSpec);
  } else if (Array.isArray(config.options)) {
    spec.enumValues = summarizeEnum(config.options);
  }
  if (config.default !== undefined) spec.default = config.default;
  if (typeof config.min === "number") spec.min = config.min;
  if (typeof config.max === "number") spec.max = config.max;
  if (typeof config.tooltip === "string") spec.tooltip = config.tooltip;
  return spec;
}

/**
 * Fetch one node class's schema. Returns null when the server is unreachable or
 * doesn't know the class — callers treat that as "no schema available" and fall
 * back to graph-only reasoning rather than failing the session.
 */
export async function fetchNodeSchema(baseUrl: string, classType: string): Promise<NodeSchema | null> {
  const base = normalizeBaseUrl(baseUrl);
  const cacheKey = `${base}::${classType}`;
  if (schemaCache.has(cacheKey)) return schemaCache.get(cacheKey)!;

  let schema: NodeSchema | null = null;
  try {
    const res = await fetch(`${base}/object_info/${encodeURIComponent(classType)}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const body = await res.json();
      const entry = body?.[classType];
      if (entry) {
        const inputs: NodeInputSpec[] = [];
        for (const [name, raw] of Object.entries(entry.input?.required ?? {})) {
          inputs.push(parseInputSpec(name, raw, true));
        }
        for (const [name, raw] of Object.entries(entry.input?.optional ?? {})) {
          inputs.push(parseInputSpec(name, raw, false));
        }
        schema = {
          classType,
          displayName: entry.display_name,
          description: entry.description,
          inputs,
        };
      }
    }
  } catch {
    // Unreachable server / timeout — cache the miss so a session against an
    // offline ComfyUI doesn't stall on every lookup.
  }

  schemaCache.set(cacheKey, schema);
  return schema;
}

export function clearNodeSchemaCache(): void {
  schemaCache.clear();
}

/** Probe reachability once so the agent's prompt can state whether schemas are available. */
export async function objectInfoAvailable(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${normalizeBaseUrl(baseUrl)}/object_info/SaveImage`, {
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
