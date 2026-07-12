import { db, schema } from "../db/client";
import { runFFmpeg, getMediaInfo } from "./video";
import { resolve, dirname, basename } from "path";
import { unlinkSync, statSync, readFileSync } from "fs";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";

interface STTConfig {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
}

async function getSTTConfig(): Promise<STTConfig> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return {
    apiBaseUrl: map.sttApiBaseUrl || "https://api.openai.com/v1",
    apiKey: map.sttApiKey || map.apiKey || "",
    // whisper-1 is the only OpenAI model that returns per-word timestamps
    // (verbose_json + timestamp_granularities=word), which kinetic captions
    // need to lock onto each spoken word. gpt-4o-transcribe-diarize adds
    // speaker labels but only segment-level timing — switch to it explicitly
    // if you need diarization and can accept looser caption sync.
    model: map.sttModel || "whisper-1",
  };
}

export interface WordTiming {
  /** source-file seconds */
  start: number;
  /** source-file seconds */
  end: number;
  text: string;
}

export interface TranscriptionSegment {
  start: number;
  end: number;
  text: string;
  confidence: number;
  speaker?: string;
  /** Per-word timings within this segment, in source-file seconds. */
  words?: WordTiming[];
}

async function prepareAudioForSTT(filePath: string): Promise<{ fileToSend: string; tempFile: string | null }> {
  const MAX_SIZE = 24 * 1024 * 1024;
  const fileSize = statSync(filePath).size;

  if (fileSize <= MAX_SIZE) {
    return { fileToSend: filePath, tempFile: null };
  }

  const tempFile = resolve(dirname(filePath), `_stt_tmp_${Date.now()}.mp3`);
  const result = await runFFmpeg([
    "-i", filePath,
    "-ac", "1",
    "-ar", "16000",
    "-b:a", "64k",
    tempFile,
  ]);
  if (!result.success) {
    throw new Error(`Failed to compress audio for transcription: ${result.error}`);
  }
  return { fileToSend: tempFile, tempFile };
}

async function sttRequest(
  apiBaseUrl: string,
  apiKey: string,
  formData: FormData
): Promise<Record<string, unknown>> {
  const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const url = new URL(`${apiBaseUrl}/audio/transcriptions`);
    const isHttps = url.protocol === "https:";
    const requestFn = isHttps ? httpsRequest : httpRequest;

    const fakeReq = new Request("http://localhost", { method: "POST", body: formData });
    const contentType = fakeReq.headers.get("content-type")!;

    fakeReq.arrayBuffer().then((bodyBuffer) => {
      const req = requestFn(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": contentType,
            "Authorization": `Bearer ${apiKey}`,
            "Content-Length": bodyBuffer.byteLength,
          },
          timeout: 0,
        },
        (res) => {
          res.socket?.setTimeout(0);
          let data = "";
          res.on("data", (chunk: Buffer) => { data += chunk; });
          res.on("end", () => {
            resolve({ status: res.statusCode || 0, body: data });
          });
        }
      );

      req.on("error", reject);
      req.on("socket", (socket) => {
        socket.setTimeout(0);
        socket.setKeepAlive(true, 5000);
      });

      req.write(Buffer.from(bodyBuffer));
      req.end();
    }).catch(reject);
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`STT API error ${response.status}: ${response.body}`);
  }

  return JSON.parse(response.body);
}

function isDiarizeModel(model: string): boolean {
  return model.includes("diarize");
}

const MAX_CHUNK_DURATION = 1200;
const CHUNK_OVERLAP = 5;

async function transcribeChunk(
  filePath: string,
  config: STTConfig,
  language?: string,
): Promise<TranscriptionSegment[]> {
  const { fileToSend, tempFile } = await prepareAudioForSTT(filePath);

  try {
    const fileBuffer = readFileSync(fileToSend);
    const fileName = basename(fileToSend);
    const file = new Blob([fileBuffer], { type: "audio/mpeg" });
    const formData = new FormData();
    formData.append("file", file, fileName);
    formData.append("model", config.model);

    if (isDiarizeModel(config.model)) {
      // NOTE: OpenAI's gpt-4o-transcribe-diarize supports ONLY json/text/
      // diarized_json and explicitly rejects timestamp_granularities[] — it
      // returns speaker segments, never word-level timing. So we do NOT request
      // word granularity here (it would 400). Word-accurate captions require a
      // word-capable model like whisper-1 (the verbose_json branch below).
      // We still parse per-segment words if a compatible endpoint returns them.
      formData.append("response_format", "diarized_json");
      formData.append("chunking_strategy", "auto");
    } else {
      formData.append("response_format", "verbose_json");
      // Word-level granularity is what lets kinetic captions lock onto each
      // spoken word instead of being spaced evenly across the segment.
      // Supported by whisper-1; other gpt-4o-* models only return segments.
      formData.append("timestamp_granularities[]", "word");
      formData.append("timestamp_granularities[]", "segment");
    }

    if (language) {
      formData.append("language", language);
    }

    const data = await sttRequest(config.apiBaseUrl, config.apiKey, formData);
    return parseTranscriptionResponse(data);
  } finally {
    if (tempFile) {
      try { unlinkSync(tempFile); } catch {}
    }
  }
}

async function transcribeInChunks(
  filePath: string,
  totalDuration: number,
  config: STTConfig,
  language?: string,
): Promise<TranscriptionSegment[]> {
  const chunkDir = dirname(filePath);
  const chunks: Array<{ path: string; startOffset: number }> = [];

  let offset = 0;
  let idx = 0;
  while (offset < totalDuration) {
    const chunkEnd = Math.min(offset + MAX_CHUNK_DURATION, totalDuration);
    const chunkPath = resolve(chunkDir, `_stt_chunk_${Date.now()}_${idx}.mp3`);

    const result = await runFFmpeg([
      "-i", filePath,
      "-ss", offset.toString(),
      "-to", chunkEnd.toString(),
      "-ac", "1",
      "-ar", "16000",
      "-b:a", "64k",
      chunkPath,
    ]);

    if (!result.success) {
      for (const c of chunks) { try { unlinkSync(c.path); } catch {} }
      throw new Error(`Failed to split audio for chunked transcription: ${result.error}`);
    }

    chunks.push({ path: chunkPath, startOffset: offset });
    offset = chunkEnd - CHUNK_OVERLAP;
    if (chunkEnd >= totalDuration) break;
    idx++;
  }

  console.log(`[STT] Splitting ${totalDuration.toFixed(0)}s audio into ${chunks.length} chunks`);

  const allSegments: TranscriptionSegment[] = [];
  try {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      console.log(`[STT] Transcribing chunk ${i + 1}/${chunks.length} (offset ${chunk.startOffset.toFixed(0)}s)`);
      const segments = await transcribeChunk(chunk.path, config, language);

      for (const seg of segments) {
        allSegments.push({
          ...seg,
          start: seg.start + chunk.startOffset,
          end: seg.end + chunk.startOffset,
          words: seg.words?.map((w) => ({
            ...w,
            start: w.start + chunk.startOffset,
            end: w.end + chunk.startOffset,
          })),
        });
      }
    }
  } finally {
    for (const c of chunks) { try { unlinkSync(c.path); } catch {} }
  }

  return deduplicateOverlappingSegments(allSegments);
}

function deduplicateOverlappingSegments(segments: TranscriptionSegment[]): TranscriptionSegment[] {
  if (segments.length === 0) return segments;

  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const result: TranscriptionSegment[] = [sorted[0]];

  for (let i = 1; i < sorted.length; i++) {
    const prev = result[result.length - 1];
    const curr = sorted[i];

    const overlapStart = Math.max(prev.start, curr.start);
    const overlapEnd = Math.min(prev.end, curr.end);
    const overlapDuration = overlapEnd - overlapStart;
    const minDuration = Math.min(prev.end - prev.start, curr.end - curr.start);

    if (overlapDuration > 0 && minDuration > 0 && overlapDuration / minDuration > 0.5) {
      if ((curr.end - curr.start) > (prev.end - prev.start)) {
        result[result.length - 1] = curr;
      }
    } else {
      result.push(curr);
    }
  }

  return result;
}

export async function transcribeAudio(
  filePath: string,
  language?: string
): Promise<TranscriptionSegment[]> {
  const config = await getSTTConfig();

  if (!config.apiKey) {
    throw new Error("No API key configured for speech-to-text. Set sttApiKey or apiKey in settings.");
  }

  const info = await getMediaInfo(filePath);
  if (info.duration > MAX_CHUNK_DURATION) {
    return transcribeInChunks(filePath, info.duration, config, language);
  }

  return transcribeChunk(filePath, config, language);
}

/**
 * Normalize a provider word object ({word|punctuated_word|text, start, end})
 * into a WordTiming in seconds. Returns null if it lacks usable timing.
 */
function normalizeWord(w: Record<string, unknown>, msTimes = false): WordTiming | null {
  const text = String((w.punctuated_word ?? w.word ?? w.text ?? "")).trim();
  const rawStart = w.start as number | undefined;
  const rawEnd = w.end as number | undefined;
  if (text.length === 0 || rawStart == null || rawEnd == null) return null;
  const scale = msTimes ? 1 / 1000 : 1;
  return { text, start: rawStart * scale, end: rawEnd * scale };
}

/**
 * Attach a flat word list to segments by time-containment (word midpoint falls
 * within [seg.start, seg.end]). Used when a provider returns top-level words
 * separate from segments (e.g. OpenAI verbose_json with word granularity).
 */
function attachWordsToSegments(
  segments: TranscriptionSegment[],
  words: WordTiming[],
): void {
  if (words.length === 0) return;
  for (const seg of segments) {
    const inSeg = words.filter((w) => {
      const mid = (w.start + w.end) / 2;
      return mid >= seg.start - 0.001 && mid <= seg.end + 0.001;
    });
    if (inSeg.length > 0) seg.words = inSeg;
  }
}

function extractTopLevelWords(data: Record<string, unknown>): WordTiming[] {
  if (!Array.isArray(data.words)) return [];
  return (data.words as Array<Record<string, unknown>>)
    .map((w) => normalizeWord(w))
    .filter((w): w is WordTiming => w !== null);
}

function parseTranscriptionResponse(data: Record<string, unknown>): TranscriptionSegment[] {
  const topLevelWords = extractTopLevelWords(data);

  if (data.segments && Array.isArray(data.segments)) {
    const segments = data.segments as Array<Record<string, unknown>>;
    const mapSeg = (seg: Record<string, unknown>, diarized: boolean): TranscriptionSegment => {
      // Prefer per-segment words if the provider nests them there.
      const segWords = Array.isArray(seg.words)
        ? (seg.words as Array<Record<string, unknown>>)
            .map((w) => normalizeWord(w))
            .filter((w): w is WordTiming => w !== null)
        : undefined;
      return {
        start: seg.start as number,
        end: seg.end as number,
        text: (seg.text as string || "").trim(),
        confidence: diarized ? 0.95 : (seg.avg_logprob ? Math.exp(seg.avg_logprob as number) : 0.9),
        speaker: seg.speaker != null ? String(seg.speaker) : undefined,
        words: segWords && segWords.length > 0 ? segWords : undefined,
      };
    };

    const diarized = segments.length > 0 && "speaker" in segments[0];
    const result = segments.map((seg) => mapSeg(seg, diarized));

    // If words came separately (top-level), distribute them into segments.
    const anySegWords = result.some((s) => s.words && s.words.length > 0);
    if (!anySegWords && topLevelWords.length > 0) {
      attachWordsToSegments(result, topLevelWords);
    }
    return result;
  }

  const results = data.results as Record<string, unknown> | undefined;
  if (results?.channels) {
    const channels = results.channels as Array<Record<string, unknown>>;
    const alt = (channels[0]?.alternatives as Array<Record<string, unknown>>)?.[0];
    if (alt?.words && Array.isArray(alt.words)) {
      return wordsToSegments(alt.words as Array<Record<string, unknown>>);
    }
  }

  if (data.utterances && Array.isArray(data.utterances)) {
    return (data.utterances as Array<Record<string, unknown>>).map((utt) => {
      const words = Array.isArray(utt.words)
        ? (utt.words as Array<Record<string, unknown>>)
            .map((w) => normalizeWord(w, true))
            .filter((w): w is WordTiming => w !== null)
        : undefined;
      return {
        start: (utt.start as number) / 1000,
        end: (utt.end as number) / 1000,
        text: (utt.text as string || "").trim(),
        confidence: (utt.confidence as number) ?? 0.9,
        speaker: utt.speaker != null ? String(utt.speaker) : undefined,
        words: words && words.length > 0 ? words : undefined,
      };
    });
  }

  return [{
    start: 0,
    end: 0,
    text: (data.text as string) || "",
    confidence: 0.9,
  }];
}

function wordsToSegments(words: Array<Record<string, unknown>>): TranscriptionSegment[] {
  if (words.length === 0) return [];

  const segments: TranscriptionSegment[] = [];
  let currentSpeaker = words[0].speaker as number | undefined;
  let segStart = (words[0].start as number) ?? 0;
  let segWords: string[] = [];
  let segTimings: WordTiming[] = [];
  let segConfidence: number[] = [];

  const flush = (endTime: number) => {
    if (segWords.length === 0) return;
    segments.push({
      start: segStart,
      end: endTime,
      text: segWords.join(" ").trim(),
      confidence: segConfidence.length > 0
        ? segConfidence.reduce((a, b) => a + b, 0) / segConfidence.length
        : 0.9,
      speaker: currentSpeaker != null ? String(currentSpeaker) : undefined,
      words: segTimings.length > 0 ? segTimings : undefined,
    });
  };

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const speaker = word.speaker as number | undefined;
    const wordText = (word.punctuated_word || word.word) as string || "";

    if (speaker !== currentSpeaker && segWords.length > 0) {
      flush((words[i - 1]?.end as number) ?? segStart);
      segStart = (word.start as number) ?? 0;
      segWords = [];
      segTimings = [];
      segConfidence = [];
      currentSpeaker = speaker;
    }

    segWords.push(wordText);
    const timing = normalizeWord(word);
    if (timing) segTimings.push(timing);
    if (word.confidence != null) segConfidence.push(word.confidence as number);
  }

  flush((words[words.length - 1]?.end as number) ?? segStart);

  return segments;
}
