import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "./nanoid";

interface EmbeddingConfig {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
}

async function getEmbeddingConfig(): Promise<EmbeddingConfig> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return {
    apiBaseUrl: map.embeddingApiBaseUrl || map.apiBaseUrl || "http://localhost:11434/v1",
    apiKey: map.embeddingApiKey || map.apiKey || "ollama",
    model: map.embeddingModel || "text-embedding-3-small",
  };
}

export async function fetchEmbeddings(texts: string[]): Promise<number[][]> {
  const config = await getEmbeddingConfig();

  const res = await fetch(`${config.apiBaseUrl}/embeddings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      input: texts,
    }),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Embedding API error ${res.status}: ${errorText}`);
  }

  const data = await res.json();
  const sorted = (data.data as Array<{ embedding: number[]; index: number }>)
    .sort((a, b) => a.index - b.index);
  return sorted.map((d) => d.embedding);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

const CHUNK_SIZE = 4;

export async function embedTrackTranscriptions(trackId: string): Promise<number> {
  await db.delete(schema.transcriptionEmbeddings)
    .where(eq(schema.transcriptionEmbeddings.trackId, trackId));

  const segments = await db.select().from(schema.transcriptions)
    .where(eq(schema.transcriptions.trackId, trackId));
  segments.sort((a, b) => a.startTime - b.startTime);

  if (segments.length === 0) return 0;

  const chunks: Array<{
    segmentIds: string[];
    startTime: number;
    endTime: number;
    text: string;
  }> = [];

  for (let i = 0; i < segments.length; i += CHUNK_SIZE) {
    const group = segments.slice(i, i + CHUNK_SIZE);
    chunks.push({
      segmentIds: group.map((s) => s.id),
      startTime: group[0].startTime,
      endTime: group[group.length - 1].endTime,
      text: group.map((s) => s.text).join(" "),
    });
  }

  const BATCH_SIZE = 100;
  const now = new Date().toISOString();
  let stored = 0;

  for (let b = 0; b < chunks.length; b += BATCH_SIZE) {
    const batch = chunks.slice(b, b + BATCH_SIZE);
    const embeddings = await fetchEmbeddings(batch.map((c) => c.text));

    for (let i = 0; i < batch.length; i++) {
      await db.insert(schema.transcriptionEmbeddings).values({
        id: newId(),
        trackId,
        segmentIds: JSON.stringify(batch[i].segmentIds),
        startTime: batch[i].startTime,
        endTime: batch[i].endTime,
        text: batch[i].text,
        embedding: JSON.stringify(embeddings[i]),
        createdAt: now,
      });
      stored++;
    }
  }

  return stored;
}

export interface SemanticSearchResult {
  trackId: string;
  trackName: string;
  startTime: number;
  endTime: number;
  text: string;
  score: number;
  segments: Array<{ id: string; startTime: number; endTime: number; text: string }>;
}

export async function searchTranscriptSemantic(
  projectId: string,
  query: string,
  opts: { trackId?: string; topK?: number; timeStart?: number; timeEnd?: number } = {}
): Promise<SemanticSearchResult[]> {
  const topK = opts.topK ?? 10;

  const [queryEmbedding] = await fetchEmbeddings([query]);

  const tracks = await db.select().from(schema.tracks)
    .where(eq(schema.tracks.projectId, projectId));
  const trackMap = new Map(tracks.map((t: any) => [t.id, t] as const));

  let allEmbeddings: Array<typeof schema.transcriptionEmbeddings.$inferSelect> = [];
  const targetTrackIds = opts.trackId ? [opts.trackId] : tracks.map((t) => t.id);

  for (const tid of targetTrackIds) {
    const rows = await db.select().from(schema.transcriptionEmbeddings)
      .where(eq(schema.transcriptionEmbeddings.trackId, tid));
    allEmbeddings.push(...rows);
  }

  if (opts.timeStart !== undefined || opts.timeEnd !== undefined) {
    allEmbeddings = allEmbeddings.filter((e) => {
      if (opts.timeStart !== undefined && e.endTime < opts.timeStart) return false;
      if (opts.timeEnd !== undefined && e.startTime > opts.timeEnd) return false;
      return true;
    });
  }

  const scored = allEmbeddings.map((e) => {
    const vec = JSON.parse(e.embedding) as number[];
    return { entry: e, score: cosineSimilarity(queryEmbedding, vec) };
  });

  scored.sort((a, b) => b.score - a.score);
  const topResults = scored.slice(0, topK);

  const results: SemanticSearchResult[] = [];
  for (const { entry, score } of topResults) {
    const segmentIds: string[] = JSON.parse(entry.segmentIds);
    const segments: Array<{ id: string; startTime: number; endTime: number; text: string }> = [];

    for (const sid of segmentIds) {
      const [seg] = await db.select().from(schema.transcriptions)
        .where(eq(schema.transcriptions.id, sid));
      if (seg) {
        segments.push({ id: seg.id, startTime: seg.startTime, endTime: seg.endTime, text: seg.text });
      }
    }

    const track = trackMap.get(entry.trackId);
    results.push({
      trackId: entry.trackId,
      trackName: (track as any)?.name ?? "Unknown",
      startTime: entry.startTime,
      endTime: entry.endTime,
      text: entry.text,
      score,
      segments,
    });
  }

  return results;
}
