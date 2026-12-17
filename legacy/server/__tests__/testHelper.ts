/**
 * Test helper: provides access to the db and utilities for creating test data.
 */
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../lib/nanoid";

export { db, schema, eq, newId };

export async function createTestProject(name = "Test Project"): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.projects).values({ id, name, createdAt: now, updatedAt: now });
  return id;
}

export async function createTestTrack(
  projectId: string,
  opts: { name?: string; type?: string; order?: number } = {}
): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.tracks).values({
    id,
    projectId,
    name: opts.name || "Test Track",
    type: opts.type || "video",
    order: opts.order ?? 0,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

export async function createTestClip(
  trackId: string,
  opts: {
    type?: string;
    filePath?: string;
    fileName?: string;
    duration?: number;
    trimStart?: number;
    trimEnd?: number;
    offset?: number;
    speed?: number;
    linkedClipId?: string;
    locked?: number;
    fadeIn?: number;
    fadeOut?: number;
  } = {}
): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  const duration = opts.duration ?? 10;
  await db.insert(schema.clips).values({
    id,
    trackId,
    type: opts.type || "video",
    filePath: opts.filePath || "test.mp4",
    fileName: opts.fileName || "test.mp4",
    duration,
    trimStart: opts.trimStart ?? 0,
    trimEnd: opts.trimEnd ?? duration,
    offset: opts.offset ?? 0,
    speed: opts.speed ?? 1,
    linkedClipId: opts.linkedClipId || null,
    locked: opts.locked ?? 0,
    fadeIn: opts.fadeIn ?? 0,
    fadeOut: opts.fadeOut ?? 0,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

export async function createTestOverlay(
  trackId: string,
  opts: {
    type?: string;
    name?: string;
    startTime?: number;
    endTime?: number;
    properties?: string;
  } = {}
): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.overlays).values({
    id,
    trackId,
    type: opts.type || "text",
    name: opts.name || "Test Overlay",
    startTime: opts.startTime ?? 0,
    endTime: opts.endTime ?? 5,
    properties: opts.properties || JSON.stringify({ text: "hello" }),
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

export async function createTestTransition(
  trackId: string,
  clipAId: string,
  clipBId: string,
  opts: { type?: string; duration?: number } = {}
): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.transitions).values({
    id,
    trackId,
    clipAId,
    clipBId,
    type: opts.type || "crossfade",
    duration: opts.duration ?? 1.0,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

export async function createTestAsset(
  projectId: string,
  opts: {
    type?: string;
    filePath?: string;
    fileName?: string;
    prompt?: string;
    negativePrompt?: string;
    seed?: number;
    workflowId?: string;
    workflowName?: string;
    generationTool?: string;
    generationParams?: string;
    tags?: string;
    favorite?: number;
    onTimeline?: number;
  } = {}
): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.assets).values({
    id,
    projectId,
    type: opts.type || "image",
    filePath: opts.filePath || "test.png",
    fileName: opts.fileName || "test.png",
    prompt: opts.prompt ?? "a test image",
    negativePrompt: opts.negativePrompt,
    seed: opts.seed,
    workflowId: opts.workflowId,
    workflowName: opts.workflowName,
    generationTool: opts.generationTool || "generate_image",
    generationParams: opts.generationParams,
    tags: opts.tags || "[]",
    favorite: opts.favorite ?? 0,
    onTimeline: opts.onTimeline ?? 0,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

export async function cleanupProject(projectId: string) {
  await db.delete(schema.assets).where(eq(schema.assets.projectId, projectId));
  await db.delete(schema.undoActions).where(eq(schema.undoActions.projectId, projectId));
  await db.delete(schema.projects).where(eq(schema.projects.id, projectId));
}
