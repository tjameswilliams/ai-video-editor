import { resolve, sep } from "path";
import { existsSync, mkdirSync } from "fs";
import { writeFile } from "fs/promises";
import { getUploadsDir } from "./config";
import { newId } from "./nanoid";

/** Ensure the uploads dir exists and return its absolute path. */
export function ensureUploadsDir(): string {
  const dir = getUploadsDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Derive a safe file extension from a user-supplied filename. Only short
 * alphanumeric extensions are allowed; anything else - including path
 * separators smuggled through a crafted name like `x.png/../../evil` - collapses
 * to `bin`. Stored names are built as `<server-id>.<ext>`, so constraining the
 * extension closes the path-traversal-on-write vector at the source.
 */
export function safeExtension(rawName: string | null | undefined): string {
  const ext = (rawName ?? "").split(".").pop()?.toLowerCase() ?? "";
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : "bin";
}

/**
 * Resolve `segments` against `baseDir` and assert the result stays inside it.
 * Returns the absolute path, or `null` when the path escapes the base (an
 * absolute segment, `..` traversal, or a decoded separator). Callers should
 * treat `null` as a 400/404 rather than touching the filesystem.
 */
export function resolveWithin(baseDir: string, ...segments: string[]): string | null {
  const base = resolve(baseDir);
  const full = resolve(base, ...segments);
  if (full !== base && !full.startsWith(base + sep)) return null;
  return full;
}

/**
 * Resolve a caller-supplied filename against the uploads dir with containment
 * enforced. Returns `null` on traversal.
 */
export function resolveUploadPath(filename: string): string | null {
  return resolveWithin(ensureUploadsDir(), filename);
}

/**
 * Write a buffer into the uploads dir under a fresh `<id>.<ext>` stored name.
 * Shared by the upload route and the external-agent MCP surface.
 */
export async function saveUploadBuffer(
  buffer: Buffer,
  originalName: string
): Promise<{ storedName: string; url: string; filePath: string }> {
  const storedName = `${newId()}.${safeExtension(originalName)}`;
  const filePath = resolve(ensureUploadsDir(), storedName);
  await writeFile(filePath, buffer);
  return { storedName, url: `/api/uploads/${storedName}`, filePath };
}

/** Chat-transcript roles persisted by the message endpoints. */
export const CHAT_MESSAGE_ROLES = ["user", "assistant"] as const;
export type ChatMessageRole = (typeof CHAT_MESSAGE_ROLES)[number];

export function isValidChatMessageRole(role: unknown): role is ChatMessageRole {
  return typeof role === "string" && (CHAT_MESSAGE_ROLES as readonly string[]).includes(role);
}
