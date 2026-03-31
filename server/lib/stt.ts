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
    model: map.sttModel || "gpt-4o-transcribe-diarize",
  };
}

export interface TranscriptionSegment {
  start: number;
  end: number;
  text: string;
  confidence: number;
  speaker?: string;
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
      formData.append("response_format", "diarized_json");
      formData.append("chunking_strategy", "auto");
    } else {
      formData.append("response_format", "verbose_json");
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

function parseTranscriptionResponse(data: Record<string, unknown>): TranscriptionSegment[] {
  if (data.segments && Array.isArray(data.segments)) {
    const segments = data.segments as Array<Record<string, unknown>>;
    if (segments.length > 0 && "speaker" in segments[0]) {
      return segments.map((seg) => ({
        start: seg.start as number,
        end: seg.end as number,
        text: (seg.text as string || "").trim(),
        confidence: 0.95,
        speaker: seg.speaker != null ? String(seg.speaker) : undefined,
      }));
    }

    return segments.map((seg) => ({
      start: seg.start as number,
      end: seg.end as number,
      text: (seg.text as string || "").trim(),
      confidence: seg.avg_logprob ? Math.exp(seg.avg_logprob as number) : 0.9,
      speaker: seg.speaker != null ? String(seg.speaker) : undefined,
    }));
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
    return (data.utterances as Array<Record<string, unknown>>).map((utt) => ({
      start: (utt.start as number) / 1000,
      end: (utt.end as number) / 1000,
      text: (utt.text as string || "").trim(),
      confidence: (utt.confidence as number) ?? 0.9,
      speaker: utt.speaker != null ? String(utt.speaker) : undefined,
    }));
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
  let segConfidence: number[] = [];

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const speaker = word.speaker as number | undefined;
    const wordText = (word.punctuated_word || word.word) as string || "";

    if (speaker !== currentSpeaker && segWords.length > 0) {
      segments.push({
        start: segStart,
        end: (words[i - 1]?.end as number) ?? segStart,
        text: segWords.join(" ").trim(),
        confidence: segConfidence.reduce((a, b) => a + b, 0) / segConfidence.length,
        speaker: currentSpeaker != null ? String(currentSpeaker) : undefined,
      });
      segStart = (word.start as number) ?? 0;
      segWords = [];
      segConfidence = [];
      currentSpeaker = speaker;
    }

    segWords.push(wordText);
    if (word.confidence != null) segConfidence.push(word.confidence as number);
  }

  if (segWords.length > 0) {
    const lastWord = words[words.length - 1];
    segments.push({
      start: segStart,
      end: (lastWord.end as number) ?? segStart,
      text: segWords.join(" ").trim(),
      confidence: segConfidence.length > 0
        ? segConfidence.reduce((a, b) => a + b, 0) / segConfidence.length
        : 0.9,
      speaker: currentSpeaker != null ? String(currentSpeaker) : undefined,
    });
  }

  return segments;
}
