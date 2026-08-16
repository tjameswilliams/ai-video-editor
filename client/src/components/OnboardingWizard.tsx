import { useState } from "react";
import { useStore } from "../store";
import { api } from "../api/client";

/**
 * First-run setup wizard. Shown by App.tsx when settings have loaded and no
 * LLM has ever been configured. Three steps:
 *
 *   1. pick a provider (presets with per-provider directions),
 *   2. enter credentials, load the live model list, test the connection,
 *   3. pick a starting template - which creates a project and hands the
 *      conversation to the agent itself, or drops into the empty editor.
 *
 * Saving writes the standard settings keys (apiBaseUrl/apiKey/model/provider)
 * plus onboardingComplete="true" so the wizard never re-triggers, even if the
 * user later clears their key.
 */

interface ProviderPreset {
  id: string;
  name: string;
  tagline: string;
  baseUrl: string;
  provider: "openai" | "anthropic";
  needsKey: boolean;
  local: boolean;
  defaultModel: string;
  directions: string;
  keyUrl?: string;
}

const PROVIDERS: ProviderPreset[] = [
  {
    id: "openrouter",
    name: "OpenRouter",
    tagline: "One key, hundreds of models - easiest way to start",
    baseUrl: "https://openrouter.ai/api/v1",
    provider: "openai",
    needsKey: true,
    local: false,
    defaultModel: "anthropic/claude-sonnet-4.5",
    directions: "Sign up at openrouter.ai, add a few dollars of credit, and create a key (it starts with sk-or-). You can switch between Claude, GPT, Gemini and open models without changing anything else.",
    keyUrl: "https://openrouter.ai/keys",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    tagline: "Claude directly from the source",
    baseUrl: "https://api.anthropic.com",
    provider: "anthropic",
    needsKey: true,
    local: false,
    defaultModel: "claude-sonnet-4-5",
    directions: "Create a key in the Anthropic Console (it starts with sk-ant-). Claude Sonnet is a great fit for the editing agent.",
    keyUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    id: "openai",
    name: "OpenAI",
    tagline: "GPT models - also unlocks Whisper captions",
    baseUrl: "https://api.openai.com/v1",
    provider: "openai",
    needsKey: true,
    local: false,
    defaultModel: "gpt-5",
    directions: "Create a key at platform.openai.com. Bonus: the same key powers Whisper speech-to-text, which the caption tools use - we'll set that up for you automatically.",
    keyUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    tagline: "Very capable, very inexpensive",
    baseUrl: "https://api.deepseek.com/v1",
    provider: "openai",
    needsKey: true,
    local: false,
    defaultModel: "deepseek-chat",
    directions: "Create a key at platform.deepseek.com. Note: DeepSeek models can't see images, so the app will describe images in text for it automatically.",
    keyUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "glm",
    name: "GLM (Z.ai)",
    tagline: "GLM-4.6 - strong agentic model, generous pricing",
    baseUrl: "https://api.z.ai/api/paas/v4",
    provider: "openai",
    needsKey: true,
    local: false,
    defaultModel: "glm-4.6",
    directions: "Create a key at z.ai (Manage API Keys). GLM-4.6 is a reasoning model - leave Max Output Tokens at its default so it has room to think.",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
  },
  {
    id: "lmstudio",
    name: "LM Studio",
    tagline: "Free local models with a friendly app",
    baseUrl: "http://localhost:1234/v1",
    provider: "openai",
    needsKey: false,
    local: true,
    defaultModel: "",
    directions: "Install LM Studio from lmstudio.ai, download a model (try a recent Qwen or Llama), then open the Developer tab and click Start Server. No API key needed - just press Load models below once it's running.",
    keyUrl: "https://lmstudio.ai",
  },
  {
    id: "llamacpp",
    name: "llama.cpp",
    tagline: "Lightweight local server for GGUF models",
    baseUrl: "http://localhost:8080/v1",
    provider: "openai",
    needsKey: false,
    local: true,
    defaultModel: "",
    directions: "Start the server with: llama-server -m your-model.gguf. The default port is 8080. No API key needed.",
  },
  {
    id: "vllm",
    name: "vLLM",
    tagline: "High-throughput local serving (GPU)",
    baseUrl: "http://localhost:8000/v1",
    provider: "openai",
    needsKey: false,
    local: true,
    defaultModel: "",
    directions: "Start with: vllm serve <model-name>. The default port is 8000. No API key needed.",
  },
];

interface Template {
  id: string;
  emoji: string;
  title: string;
  description: string;
  projectName: string;
  /** First chat message - hands the rest of setup to the agent itself. */
  kickoff: string;
}

const TEMPLATES: Template[] = [
  {
    id: "tiktok",
    emoji: "🎬",
    title: "Record a TikTok with kinetic captions",
    description: "Record yourself, transcribe it, and add word-by-word animated captions.",
    projectName: "My First Short",
    kickoff:
      "I'm brand new to this app. I want to record a short vertical video (TikTok style) and add kinetic captions to it. Walk me through it step by step: check that speech-to-text is configured (tell me exactly what to put in Settings if it isn't), then tell me how to record a clip with the Record button, and once I have a clip, transcribe it and add kinetic captions. Keep each step short and wait for me between steps.",
  },
  {
    id: "comfyui",
    emoji: "🎥",
    title: "Cinematic AI video with ComfyUI",
    description: "Connect a ComfyUI instance and build multi-shot generated timelines.",
    projectName: "AI Cinematic",
    kickoff:
      "I'm brand new to this app. I want to generate AI video through ComfyUI and build a multi-shot cinematic timeline. Start by checking whether ComfyUI is configured and reachable; if not, walk me through pointing the app at my ComfyUI server (Settings → ComfyUI) and uploading a workflow. Then help me plan a first short sequence of shots. Keep each step short and wait for me between steps.",
  },
  {
    id: "styleguide",
    emoji: "🎨",
    title: "Set up a brand styleguide",
    description: "Lock in colors, fonts, and a look so every video stays on-brand.",
    projectName: "Brand Kit",
    kickoff:
      "I'm brand new to this app. I want to set up a styleguide that locks in my brand (colors, fonts, tone) so all my marketing videos stay consistent. Ask me about my brand one question at a time, then create the styleguide and show me how it gets applied when we make graphics and videos.",
  },
  {
    id: "infographic",
    emoji: "📊",
    title: "Rich infographic video",
    description: "Animated data-driven graphics rendered with Remotion.",
    projectName: "Infographic Video",
    kickoff:
      "I'm brand new to this app. I want to create a rich animated infographic video. Ask me what data or story I want to visualize, then build it with the infographic tools, explaining what you're doing as you go. Keep each step short and wait for me between steps.",
  },
];

type Step = "provider" | "credentials" | "template";

export function OnboardingWizard({ onDone }: { onDone: () => void }) {
  const updateSettings = useStore((s) => s.updateSettings);
  const createProject = useStore((s) => s.createProject);
  const sendChatMessage = useStore((s) => s.sendChatMessage);

  const [step, setStep] = useState<Step>("provider");
  const [preset, setPreset] = useState<ProviderPreset | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState<"models" | "test" | "save" | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; detail: string } | null>(null);

  const pickProvider = (p: ProviderPreset) => {
    setPreset(p);
    setBaseUrl(p.baseUrl);
    setApiKey("");
    setModel(p.defaultModel);
    setModels([]);
    setStatus(null);
    setStep("credentials");
  };

  const loadModels = async () => {
    if (!preset) return;
    setBusy("models");
    setStatus(null);
    try {
      const res = await api.llmModels({ apiBaseUrl: baseUrl, apiKey, provider: preset.provider });
      setModels(res.models);
      if (!res.ok) setStatus({ ok: false, detail: res.detail });
      else if (res.models.length > 0 && !model) setModel(res.models[0]);
    } finally {
      setBusy(null);
    }
  };

  const testConnection = async () => {
    if (!preset) return;
    setBusy("test");
    setStatus(null);
    try {
      const res = await api.llmTest({ apiBaseUrl: baseUrl, apiKey, model, provider: preset.provider });
      setStatus(res);
    } finally {
      setBusy(null);
    }
  };

  const saveAndContinue = async () => {
    if (!preset) return;
    setBusy("save");
    try {
      const settings: Record<string, string> = {
        apiBaseUrl: baseUrl,
        apiKey,
        model,
        provider: preset.provider,
        onboardingComplete: "true",
      };
      // An OpenAI key doubles as a Whisper STT key - configure captions for free.
      if (preset.id === "openai" && apiKey) {
        settings.sttApiKey = apiKey;
      }
      await updateSettings(settings);
      setStep("template");
    } finally {
      setBusy(null);
    }
  };

  const startTemplate = async (t: Template) => {
    setBusy("save");
    try {
      await createProject({ name: t.projectName });
      onDone();
      // Fire after the wizard closes so the user watches the agent respond
      // in the editor's chat pane.
      void sendChatMessage(t.kickoff);
    } finally {
      setBusy(null);
    }
  };

  const skipToEditor = async () => {
    setBusy("save");
    try {
      await createProject({ name: "My First Project" });
      onDone();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 bg-zinc-950 z-[60] overflow-y-auto">
      <div className="max-w-2xl mx-auto px-6 py-12">
        <div className="mb-8">
          <h1 className="text-2xl font-semibold text-zinc-100">Welcome to AI Video Editor</h1>
          <p className="text-sm text-zinc-400 mt-1">
            {step === "provider" && "First, connect an AI model - it powers editing, captions, and everything the assistant does. Pick your provider:"}
            {step === "credentials" && preset && `Connect to ${preset.name}.`}
            {step === "template" && "You're connected. What do you want to make first?"}
          </p>
        </div>

        {step === "provider" && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {PROVIDERS.map((p) => (
              <button
                key={p.id}
                onClick={() => pickProvider(p)}
                className="text-left border border-zinc-800 hover:border-blue-500 rounded-lg p-4 bg-zinc-900 transition-colors"
              >
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-zinc-100">{p.name}</span>
                  {p.local && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-900/60 text-emerald-300">
                      free · runs on your Mac
                    </span>
                  )}
                </div>
                <p className="text-xs text-zinc-500 mt-1">{p.tagline}</p>
              </button>
            ))}
          </div>
        )}

        {step === "credentials" && preset && (
          <div className="space-y-4">
            <div className="border border-zinc-800 rounded-lg p-4 bg-zinc-900">
              <p className="text-xs text-zinc-400 leading-relaxed">{preset.directions}</p>
              {preset.keyUrl && (
                <a
                  href={preset.keyUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-block mt-2 text-xs text-blue-400 underline"
                >
                  {preset.needsKey ? "Open the API key page ↗" : "Get it here ↗"}
                </a>
              )}
            </div>

            <div>
              <label className="block text-xs text-zinc-400 mb-1">API Base URL</label>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                className="w-full bg-zinc-800 text-zinc-200 text-sm px-3 py-2 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 font-mono"
              />
            </div>

            {preset.needsKey && (
              <div>
                <label className="block text-xs text-zinc-400 mb-1">API Key</label>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="Paste your key here"
                  className="w-full bg-zinc-800 text-zinc-200 text-sm px-3 py-2 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 font-mono"
                />
              </div>
            )}

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs text-zinc-400">Model</label>
                <button
                  onClick={loadModels}
                  disabled={busy !== null}
                  className="text-[11px] text-blue-400 hover:text-blue-300 disabled:opacity-50"
                >
                  {busy === "models" ? "Loading…" : "Load models"}
                </button>
              </div>
              {models.length > 0 ? (
                <select
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="w-full bg-zinc-800 text-zinc-200 text-sm px-3 py-2 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
                >
                  {!models.includes(model) && model && <option value={model}>{model}</option>}
                  {models.map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
              ) : (
                <input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={preset.local ? "Load models once your server is running" : "Model name"}
                  className="w-full bg-zinc-800 text-zinc-200 text-sm px-3 py-2 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 font-mono"
                />
              )}
            </div>

            {status && (
              <p className={`text-xs ${status.ok ? "text-emerald-400" : "text-red-400"}`}>
                {status.ok ? "✓ " : "✗ "}
                {status.detail}
              </p>
            )}

            <div className="flex items-center gap-2 pt-2">
              <button
                onClick={() => setStep("provider")}
                className="text-xs px-3 py-2 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
              >
                ← Back
              </button>
              <div className="flex-1" />
              <button
                onClick={testConnection}
                disabled={busy !== null || !model}
                className="text-xs px-3 py-2 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-200 disabled:opacity-50"
              >
                {busy === "test" ? "Testing…" : "Test connection"}
              </button>
              <button
                onClick={saveAndContinue}
                disabled={busy !== null || !model || (preset.needsKey && !apiKey)}
                className="text-xs px-4 py-2 rounded bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50"
                title={status?.ok ? undefined : "You can continue without testing, but testing first is recommended"}
              >
                {busy === "save" ? "Saving…" : "Save & continue"}
              </button>
            </div>
          </div>
        )}

        {step === "template" && (
          <div className="space-y-3">
            {TEMPLATES.map((t) => (
              <button
                key={t.id}
                onClick={() => startTemplate(t)}
                disabled={busy !== null}
                className="w-full text-left border border-zinc-800 hover:border-blue-500 rounded-lg p-4 bg-zinc-900 transition-colors disabled:opacity-50 flex gap-3 items-start"
              >
                <span className="text-2xl leading-none mt-0.5">{t.emoji}</span>
                <span>
                  <span className="block text-sm font-medium text-zinc-100">{t.title}</span>
                  <span className="block text-xs text-zinc-500 mt-1">{t.description}</span>
                </span>
              </button>
            ))}
            <div className="pt-2 text-center">
              <button
                onClick={skipToEditor}
                disabled={busy !== null}
                className="text-xs text-zinc-500 hover:text-zinc-300 underline disabled:opacity-50"
              >
                Skip - just take me to the editor
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
