/**
 * GET /api/preflight - on-demand dependency health checks.
 *
 * The single source of truth for "is this install actually ready to use?".
 * Consumed by the first-run wizard (test-connection button), the settings
 * UI, and the onboarding agent - every check returns a human-readable
 * `detail` so a failure can be shown to a non-technical user verbatim
 * instead of undici's bare "fetch failed".
 *
 * Query: ?checks=llm,ffmpeg (comma list) to run a subset; default runs all.
 * Checks are independent and run concurrently; one hanging dependency can't
 * block the rest (each has its own timeout).
 */

import { Hono } from "hono";
import { execFile } from "child_process";
import { existsSync } from "fs";
import { join } from "path";
import {
  getFfmpegPath,
  getFfprobePath,
  getChromeExecutablePath,
  getDataDir,
} from "../lib/config";
import { db, schema } from "../db/client";

export interface PreflightResult {
  ok: boolean;
  /** Human-readable status - safe to show a non-technical user verbatim. */
  detail: string;
  ms: number;
}

import { diagnoseConnectionError } from "../lib/connectionDiagnostics";

const app = new Hono();

async function timed(fn: () => Promise<Omit<PreflightResult, "ms">>): Promise<PreflightResult> {
  const t0 = Date.now();
  try {
    const r = await fn();
    return { ...r, ms: Date.now() - t0 };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      ms: Date.now() - t0,
    };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`${what} did not respond within ${Math.round(ms / 1000)}s`)), ms),
    ),
  ]);
}

function binaryVersion(bin: string, args: string[] = ["-version"]): Promise<Omit<PreflightResult, "ms">> {
  return new Promise((resolveP) => {
    execFile(bin, args, { timeout: 8_000 }, (err, stdout) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        resolveP({
          ok: false,
          detail:
            code === "ENOENT"
              ? `${bin} was not found - the binary is missing from this install.`
              : `${bin} failed to run: ${err.message}`,
        });
        return;
      }
      resolveP({ ok: true, detail: String(stdout).split("\n")[0].trim() || "ok" });
    });
  });
}

async function settingsMap(): Promise<Record<string, string>> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  return map;
}

const CHECKS: Record<string, () => Promise<Omit<PreflightResult, "ms">>> = {
  async llm() {
    const { getLLMConfig, chatCompletion } = await import("../lib/llm");
    const config = await getLLMConfig();
    if (!config.apiKey && !config.apiBaseUrl.includes("localhost") && !config.apiBaseUrl.includes("127.0.0.1")) {
      return { ok: false, detail: "No API key configured - open Settings → LLM." };
    }
    try {
      // Any 2xx response proves endpoint + key + model. Content may be empty
      // (reasoning models burn small budgets on thinking) - that's still a pass.
      await withTimeout(
        chatCompletion(
          [{ role: "user" as const, content: "Reply with OK." }],
          undefined,
          { maxOutputTokens: 256 },
        ),
        30_000,
        `The model endpoint at ${config.apiBaseUrl}`,
      );
      return { ok: true, detail: `Connected - ${config.model} responds at ${config.apiBaseUrl}.` };
    } catch (err) {
      return { ok: false, detail: diagnoseConnectionError(err, config.apiBaseUrl) };
    }
  },

  async stt() {
    const map = await settingsMap();
    const key = map.sttApiKey || map.apiKey;
    const base = map.sttApiBaseUrl || "https://api.openai.com/v1";
    if (!key) {
      return {
        ok: false,
        detail: "No speech-to-text API key - transcription and kinetic captions need one (Settings → Speech-to-Text).",
      };
    }
    return { ok: true, detail: `Configured: ${map.sttModel || "whisper-1"} at ${base}.` };
  },

  async comfyui() {
    const { getComfyConfig, testConnection } = await import("../lib/comfyuiClient");
    const config = await getComfyConfig();
    const baseUrl = config.baseUrl;
    if (!baseUrl) {
      return { ok: false, detail: "ComfyUI is not configured - only needed for AI video/image/audio generation (Settings → ComfyUI)." };
    }
    const up = await withTimeout(testConnection(baseUrl), 8_000, `ComfyUI at ${baseUrl}`).catch(() => false);
    return up
      ? { ok: true, detail: `ComfyUI is running at ${baseUrl}.` }
      : { ok: false, detail: diagnoseConnectionError(new Error("fetch failed"), baseUrl) };
  },

  async ffmpeg() {
    return binaryVersion(getFfmpegPath());
  },

  async ffprobe() {
    return binaryVersion(getFfprobePath());
  },

  async chrome() {
    const p = getChromeExecutablePath();
    if (p) {
      return existsSync(p)
        ? { ok: true, detail: "Chrome renderer is installed (bundled)." }
        : { ok: false, detail: `Chrome renderer is missing at ${p} - infographic rendering will fail. Reinstall the app.` };
    }
    // Dev mode: Remotion downloads on first render; report the cache state.
    return {
      ok: true,
      detail: "Dev mode - Remotion manages its own Chrome download on first render.",
    };
  },

  async ytdlp() {
    const cached = join(getDataDir(), "bin", "yt-dlp");
    if (existsSync(cached)) {
      return { ok: true, detail: "yt-dlp is installed (auto-managed copy)." };
    }
    const onPath = await binaryVersion("yt-dlp", ["--version"]);
    if (onPath.ok) return { ok: true, detail: `yt-dlp ${onPath.detail} found on PATH.` };
    return {
      ok: true,
      detail: "yt-dlp not installed yet - it downloads automatically the first time a web clip is fetched (needs internet).",
    };
  },

  async websearch() {
    const map = await settingsMap();
    if (map.braveSearchApiKey) return { ok: true, detail: "Web search: Brave API configured." };
    if (map.googleSearchApiKey && map.googleSearchCx) return { ok: true, detail: "Web search: Google Custom Search configured." };
    return { ok: true, detail: "Web search: no API key - falls back to DuckDuckGo scraping (may hit CAPTCHAs; a free Brave key is recommended)." };
  },
};

/**
 * Test arbitrary LLM credentials WITHOUT saving them - the first-run wizard's
 * "Test connection" button. Body: { apiBaseUrl, apiKey, model, provider }.
 */
app.post("/preflight/llm-test", async (c) => {
  const body = await c.req.json<{
    apiBaseUrl?: string;
    apiKey?: string;
    model?: string;
    provider?: string;
  }>();
  const { chatCompletion } = await import("../lib/llm");
  const baseUrl = body.apiBaseUrl || "";
  if (!baseUrl || !body.model) {
    return c.json({ ok: false, detail: "API Base URL and model are required." });
  }
  const t0 = Date.now();
  try {
    await withTimeout(
      chatCompletion([{ role: "user" as const, content: "Reply with OK." }], undefined, {
        apiBaseUrl: baseUrl,
        apiKey: body.apiKey,
        model: body.model,
        provider: body.provider,
        maxOutputTokens: 256,
      }),
      30_000,
      `The model endpoint at ${baseUrl}`,
    );
    return c.json({ ok: true, detail: `Connected - ${body.model} responds.`, ms: Date.now() - t0 });
  } catch (err) {
    return c.json({ ok: false, detail: diagnoseConnectionError(err, baseUrl), ms: Date.now() - t0 });
  }
});

/**
 * List models available at an endpoint, so the wizard can offer a dropdown
 * instead of a free-text model field. Proxied server-side (the browser can't
 * call provider APIs cross-origin). Body: { apiBaseUrl, apiKey, provider }.
 */
app.post("/preflight/llm-models", async (c) => {
  const body = await c.req.json<{ apiBaseUrl?: string; apiKey?: string; provider?: string }>();
  const baseUrl = (body.apiBaseUrl || "").replace(/\/+$/, "");
  if (!baseUrl) return c.json({ ok: false, detail: "API Base URL is required.", models: [] });

  const isAnthropic =
    body.provider === "anthropic" || (body.provider !== "openai" && baseUrl.includes("api.anthropic.com"));
  const url = isAnthropic
    ? `${baseUrl.replace(/\/v1$/, "")}/v1/models?limit=100`
    : `${baseUrl}${baseUrl.endsWith("/v1") ? "" : "/v1"}/models`;
  const headers: Record<string, string> = isAnthropic
    ? { "x-api-key": body.apiKey || "", "anthropic-version": "2023-06-01" }
    : { Authorization: `Bearer ${body.apiKey || ""}` };

  try {
    const res = await withTimeout(fetch(url, { headers }), 15_000, `The endpoint at ${baseUrl}`);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return c.json({
        ok: false,
        detail: diagnoseConnectionError(new Error(`${res.status} ${text.slice(0, 200)}`), baseUrl),
        models: [],
      });
    }
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    const models = (data.data ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === "string")
      .sort();
    return c.json({ ok: true, detail: `${models.length} models available.`, models });
  } catch (err) {
    return c.json({ ok: false, detail: diagnoseConnectionError(err, baseUrl), models: [] });
  }
});

app.get("/preflight", async (c) => {
  const requested = c.req.query("checks");
  const names = requested
    ? requested.split(",").map((s) => s.trim()).filter((s) => s in CHECKS)
    : Object.keys(CHECKS);

  const results = await Promise.all(names.map((n) => timed(CHECKS[n])));
  const checks: Record<string, PreflightResult> = {};
  names.forEach((n, i) => (checks[n] = results[i]));

  return c.json({
    ok: Object.values(checks).every((r) => r.ok),
    checks,
  });
});

export default app;
