import { useState, useEffect, useCallback, useRef } from "react";
import { useStore } from "../store";
import { useBackdropDismiss } from "../lib/useBackdropDismiss";
import { WorkflowCheckboxDropdown } from "./comfy/WorkflowCheckboxDropdown";
import { WorkflowMappingPanel } from "./comfy/WorkflowMappingPanel";
import { WorkflowSkillSection, SkillBadge } from "./comfy/WorkflowSkillSection";
import { ComfyMcpCard } from "./comfy/ComfyMcpCard";
import { MCPSettings } from "./MCPSettings";
import { ExternalAgentsSettings } from "./ExternalAgentsSettings";

const TABS = [
  { id: "llm", label: "LLM" },
  { id: "authoring", label: "Authoring" },
  { id: "subAgents", label: "Sub-agents" },
  { id: "vision", label: "Vision" },
  { id: "customTool", label: "Custom Tool" },
  { id: "stt", label: "Speech-to-Text" },
  { id: "embeddings", label: "Embeddings" },
  { id: "web", label: "Web" },
  { id: "comfyui", label: "ComfyUI" },
  { id: "mcp", label: "MCP" },
  { id: "agents", label: "External Agents" },
] as const;

type TabId = typeof TABS[number]["id"];

/**
 * The saved value of every editable field, with its default applied. Used to
 * seed the form, to reset it when settings change underneath us, and to detect
 * unsaved edits (so a stray click outside can't silently discard them).
 */
function savedForm(settings: Record<string, string>) {
  return {
    apiBaseUrl: settings.apiBaseUrl || "http://localhost:11434/v1",
    apiKey: settings.apiKey || "",
    model: settings.model || "llama3.2",
    provider: settings.provider || "auto",
    temperature: settings.temperature || "0.7",
    contextWindow: settings.contextWindow || "128000",
    maxOutputTokens: settings.maxOutputTokens || "16384",
    systemPrompt: settings.systemPrompt || "",
    sttApiBaseUrl: settings.sttApiBaseUrl || "https://api.openai.com/v1",
    sttApiKey: settings.sttApiKey || "",
    sttModel: settings.sttModel || "whisper-1",
    visionApiBaseUrl: settings.visionApiBaseUrl || "",
    visionApiKey: settings.visionApiKey || "",
    visionModel: settings.visionModel || "",
    authoringApiBaseUrl: settings.authoringApiBaseUrl || "",
    authoringApiKey: settings.authoringApiKey || "",
    authoringModel: settings.authoringModel || "",
    customToolApiBaseUrl: settings.customToolApiBaseUrl || "",
    customToolApiKey: settings.customToolApiKey || "",
    customToolModel: settings.customToolModel || "",
    customToolName: settings.customToolName || "",
    customToolDescription: settings.customToolDescription || "",
    embeddingApiBaseUrl: settings.embeddingApiBaseUrl || "",
    embeddingApiKey: settings.embeddingApiKey || "",
    embeddingModel: settings.embeddingModel || "text-embedding-3-small",
    braveSearchApiKey: settings.braveSearchApiKey || "",
    googleSearchApiKey: settings.googleSearchApiKey || "",
    googleSearchCx: settings.googleSearchCx || "",
    subAgentsEnabled: settings.subAgentsEnabled === "false" ? "false" : "true",
    genPromptApiBaseUrl: settings.genPromptApiBaseUrl || "",
    genPromptApiKey: settings.genPromptApiKey || "",
    genPromptModel: settings.genPromptModel || "",
    genPromptSystemPrompt: settings.genPromptSystemPrompt || "",
    analysisApiBaseUrl: settings.analysisApiBaseUrl || "",
    analysisApiKey: settings.analysisApiKey || "",
    analysisModel: settings.analysisModel || "",
    analysisSystemPrompt: settings.analysisSystemPrompt || "",
    clipHuntSystemPrompt: settings.clipHuntSystemPrompt || "",
  };
}

export function SettingsModal() {
  const settings = useStore((s) => s.settings);
  const updateSettings = useStore((s) => s.updateSettings);
  const setShowSettings = useStore((s) => s.setShowSettings);
  const pendingWorkflowMapping = useStore((s) => s.pendingWorkflowMapping);
  const [tab, setTab] = useState<TabId>("llm");

  // A mapping request (e.g. from a failed generation) lands on the ComfyUI tab,
  // where ComfyUISettings picks it up and opens the panel.
  useEffect(() => {
    if (pendingWorkflowMapping) setTab("comfyui");
  }, [pendingWorkflowMapping]);

  const saved = savedForm(settings);
  const [form, setForm] = useState(saved);
  const set = useCallback(
    <K extends keyof typeof saved>(key: K) =>
      (value: string) => setForm((f) => ({ ...f, [key]: value })),
    [],
  );
  const {
    apiBaseUrl, apiKey, model, provider, temperature, contextWindow, maxOutputTokens, systemPrompt,
    sttApiBaseUrl, sttApiKey, sttModel,
    visionApiBaseUrl, visionApiKey, visionModel,
    authoringApiBaseUrl, authoringApiKey, authoringModel,
    customToolApiBaseUrl, customToolApiKey, customToolModel, customToolName, customToolDescription,
    embeddingApiBaseUrl, embeddingApiKey, embeddingModel,
    braveSearchApiKey, googleSearchApiKey, googleSearchCx,
    genPromptApiBaseUrl, genPromptApiKey, genPromptModel, genPromptSystemPrompt,
    analysisApiBaseUrl, analysisApiKey, analysisModel, analysisSystemPrompt,
    clipHuntSystemPrompt,
  } = form;
  const subAgentsEnabled = form.subAgentsEnabled === "true";

  // Re-seed the form only when the persisted values actually change - keying on
  // the store object's identity would wipe in-progress edits whenever anything
  // else in the app touched settings.
  const savedKey = JSON.stringify(saved);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  useEffect(() => { setForm(savedRef.current); }, [savedKey]);

  const dirty = (Object.keys(saved) as Array<keyof typeof saved>).some((k) => saved[k] !== form[k]);

  const handleSave = async () => {
    await updateSettings(form);
    setShowSettings(false);
  };

  // Click-outside closes only on a press that started on the backdrop, and
  // never once there are unsaved changes - discarding those takes Cancel.
  const backdrop = useBackdropDismiss(() => setShowSettings(false), dirty);

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" {...backdrop}>
      <div
        className="bg-zinc-900 border border-zinc-700 rounded-lg w-[560px] max-w-[92vw] max-h-[85vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 pt-5 pb-0">
          <h2 className="text-lg font-semibold text-zinc-200 mb-3">Settings</h2>

          {/* Tabs - wrap rather than overflow the dialog */}
          <div className="flex flex-wrap gap-x-1 gap-y-0.5 border-b border-zinc-700">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`px-3 py-1.5 text-xs rounded-t transition-colors ${
                  tab === t.id
                    ? "bg-zinc-800 text-zinc-200 border-b-2 border-blue-500"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {/* Tab content */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {tab === "llm" && (
            <div className="space-y-3">
              <Field label="API Base URL" value={apiBaseUrl} onChange={set("apiBaseUrl")} />
              <Field label="API Key" value={apiKey} onChange={set("apiKey")} type="password" />
              <Field label="Model" value={model} onChange={set("model")} />
              <div>
                <label className="block text-xs text-zinc-400 mb-1">Provider Protocol</label>
                <select
                  value={provider}
                  onChange={(e) => set("provider")(e.target.value)}
                  className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
                >
                  <option value="auto">Auto-detect (Anthropic for api.anthropic.com URLs, otherwise OpenAI-compatible)</option>
                  <option value="anthropic">Anthropic Messages API</option>
                  <option value="openai">OpenAI-compatible</option>
                </select>
              </div>
              <Field label="Temperature" value={temperature} onChange={set("temperature")} />
              <Field label="Context Window" value={contextWindow} onChange={set("contextWindow")} />
              <Field label="Max Output Tokens" value={maxOutputTokens} onChange={set("maxOutputTokens")} />
              <TextAreaField
                label="System Prompt (optional)"
                value={systemPrompt}
                onChange={set("systemPrompt")}
                placeholder="Leave blank to use the built-in instructions."
                hint="Replaces the built-in agent instructions. Live project context (tracks, clips, selection, plans) is still appended so tools keep working."
              />
            </div>
          )}

          {tab === "vision" && (
            <div className="space-y-3">
              <p className="text-[10px] text-zinc-500 mb-1">For analyzing uploaded images in chat. Uses a vision-capable model to describe images so the main LLM can understand them. Leave blank to use main LLM settings.</p>
              <Field label="Vision API URL" value={visionApiBaseUrl} onChange={set("visionApiBaseUrl")} />
              <Field label="Vision API Key" value={visionApiKey} onChange={set("visionApiKey")} type="password" />
              <Field label="Vision Model" value={visionModel} onChange={set("visionModel")} />
            </div>
          )}

          {tab === "authoring" && (
            <div className="space-y-3">
              <p className="text-[10px] text-zinc-500 mb-1">Used by the custom-infographic generator to author Remotion components. Thinking-tuned models (e.g. Kimi-k2.6) are great for the planning agent but burn minutes of CoT on code generation - point this at a non-thinking model. Leave Model blank to inherit the main LLM model; leave URL/Key blank to use the main provider.</p>
              <Field label="Authoring API URL" value={authoringApiBaseUrl} onChange={set("authoringApiBaseUrl")} />
              <Field label="Authoring API Key" value={authoringApiKey} onChange={set("authoringApiKey")} type="password" />
              <Field label="Authoring Model" value={authoringModel} onChange={set("authoringModel")} />
            </div>
          )}

          {tab === "customTool" && (
            <div className="space-y-3">
              <p className="text-[10px] text-zinc-500 mb-1">Define a user-authored tool the main agent can call. Point it at any OpenAI-compatible endpoint. The Description acts as both the tool description shown to the main agent (so it knows when to call it) and the system prompt sent to this sub-LLM when invoked. Leave fields blank to disable.</p>
              <Field label="Tool Name" value={customToolName} onChange={set("customToolName")} placeholder="e.g. ask_research_specialist (snake_case)" />
              <div>
                <label className="block text-xs text-zinc-400 mb-1">Description / System Prompt</label>
                <textarea
                  value={customToolDescription}
                  onChange={(e) => set("customToolDescription")(e.target.value)}
                  rows={6}
                  placeholder="Describe what this tool does and when the main agent should call it. This is also the system prompt sent to the sub-LLM."
                  className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 resize-y"
                />
              </div>
              <Field label="API URL" value={customToolApiBaseUrl} onChange={set("customToolApiBaseUrl")} />
              <Field label="API Key" value={customToolApiKey} onChange={set("customToolApiKey")} type="password" />
              <Field label="Model" value={customToolModel} onChange={set("customToolModel")} />
            </div>
          )}

          {tab === "stt" && (
            <div className="space-y-3">
              <Field label="STT API URL" value={sttApiBaseUrl} onChange={set("sttApiBaseUrl")} />
              <Field label="STT API Key" value={sttApiKey} onChange={set("sttApiKey")} type="password" />
              <Field label="STT Model" value={sttModel} onChange={set("sttModel")} />
            </div>
          )}

          {tab === "embeddings" && (
            <div className="space-y-3">
              <p className="text-[10px] text-zinc-500 mb-1">For semantic transcript search. Leave URL blank to use main LLM API.</p>
              <Field label="Embedding API URL" value={embeddingApiBaseUrl} onChange={set("embeddingApiBaseUrl")} />
              <Field label="Embedding API Key" value={embeddingApiKey} onChange={set("embeddingApiKey")} type="password" />
              <Field label="Embedding Model" value={embeddingModel} onChange={set("embeddingModel")} />
            </div>
          )}

          {tab === "web" && (
            <div className="space-y-3">
              <p className="text-[10px] text-zinc-500 mb-1">Configure the web_search tool used by the AI for research and finding stock imagery. Brave is recommended (free tier: 2000 queries/month at <a href="https://brave.com/search/api/" target="_blank" rel="noreferrer" className="underline">brave.com/search/api/</a>). Falls back to DuckDuckGo if none are set - may hit CAPTCHA under heavy use.</p>
              <Field label="Brave Search API Key" value={braveSearchApiKey} onChange={set("braveSearchApiKey")} type="password" />
              <div className="pt-2 border-t border-zinc-800">
                <p className="text-[10px] text-zinc-500 mb-2">Or use Google Custom Search (requires an API key and a Custom Search Engine ID).</p>
                <div className="space-y-2">
                  <Field label="Google Search API Key" value={googleSearchApiKey} onChange={set("googleSearchApiKey")} type="password" />
                  <Field label="Google Search CX (engine ID)" value={googleSearchCx} onChange={set("googleSearchCx")} />
                </div>
              </div>
            </div>
          )}

          {tab === "subAgents" && (
            <div className="space-y-3">
              <p className="text-[10px] text-zinc-500 mb-1">Let the main agent delegate attention-heavy sub-tasks to focused sub-agents running under their own model, so the main thread stays on planning &amp; coordination. A single switch turns delegation on for the whole app; each sub-agent inherits the main LLM config unless overridden below.</p>
              <label className="flex items-center gap-2 text-xs text-zinc-300 select-none cursor-pointer">
                <input
                  type="checkbox"
                  checked={subAgentsEnabled}
                  onChange={(e) => set("subAgentsEnabled")(e.target.checked ? "true" : "false")}
                  className="accent-blue-500"
                />
                Enable sub-agent delegation (delegate_infographic / delegate_generation / delegate_analysis)
              </label>

              <div className="pt-2 border-t border-zinc-800">
                <p className="text-[10px] text-zinc-400 font-medium mb-1">Infographic sub-agent</p>
                <p className="text-[10px] text-zinc-500">Uses the <span className="text-zinc-400">Authoring</span> tab config (it drives the same codegen loop). Configure its model there.</p>
              </div>

              <div className="pt-2 border-t border-zinc-800">
                <p className="text-[10px] text-zinc-400 font-medium mb-2">Generation-prompt sub-agent - expands briefs into detailed prompts and runs generation. Blank inherits main LLM.</p>
                <div className="space-y-2">
                  <Field label="Gen-prompt API URL" value={genPromptApiBaseUrl} onChange={set("genPromptApiBaseUrl")} />
                  <Field label="Gen-prompt API Key" value={genPromptApiKey} onChange={set("genPromptApiKey")} type="password" />
                  <Field label="Gen-prompt Model" value={genPromptModel} onChange={set("genPromptModel")} />
                  <TextAreaField
                    label="Gen-prompt System Prompt (optional)"
                    value={genPromptSystemPrompt}
                    onChange={set("genPromptSystemPrompt")}
                    placeholder="Leave blank for the built-in prompt."
                    hint="Replaces the built-in sub-agent prompt. Attached styleguide context is still appended."
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-zinc-800">
                <p className="text-[10px] text-zinc-400 font-medium mb-2">Analysis sub-agent - read-only scene/transcript investigation. Blank inherits main LLM.</p>
                <div className="space-y-2">
                  <Field label="Analysis API URL" value={analysisApiBaseUrl} onChange={set("analysisApiBaseUrl")} />
                  <Field label="Analysis API Key" value={analysisApiKey} onChange={set("analysisApiKey")} type="password" />
                  <Field label="Analysis Model" value={analysisModel} onChange={set("analysisModel")} />
                  <TextAreaField
                    label="Analysis System Prompt (optional)"
                    value={analysisSystemPrompt}
                    onChange={set("analysisSystemPrompt")}
                    placeholder="Leave blank for the built-in prompt."
                    hint="Replaces the built-in sub-agent prompt."
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-zinc-800">
                <p className="text-[10px] text-zinc-400 font-medium mb-2">Clip-hunt sub-agent - finds web footage of someone saying something and places candidates for review.</p>
                <TextAreaField
                  label="Clip-hunt System Prompt (optional)"
                  value={clipHuntSystemPrompt}
                  onChange={set("clipHuntSystemPrompt")}
                  placeholder="Leave blank for the built-in prompt."
                  hint={'Replaces the built-in sub-agent prompt. Use the placeholders {SUBJECT}, {QUOTE}, {MAX}, and {REVIEW_TRACK_ID} - they are substituted per hunt, and clips must be placed on {REVIEW_TRACK_ID}.'}
                />
              </div>
            </div>
          )}

          {tab === "comfyui" && <ComfyUISettings />}

          {tab === "mcp" && <MCPSettings />}

          {tab === "agents" && <ExternalAgentsSettings />}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-zinc-800">
          {dirty && (
            <span className="mr-auto text-[10px] text-amber-400/80">
              Unsaved changes - Save or Cancel to close
            </span>
          )}
          <button onClick={() => setShowSettings(false)} className="text-xs px-3 py-1.5 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300">
            Cancel
          </button>
          <button onClick={handleSave} className="text-xs px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white">
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

function Field({
  label, type = "text", value, onChange, placeholder,
}: {
  label: string; type?: string; value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <div>
      <label className="block text-xs text-zinc-400 mb-1">{label}</label>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
      />
    </div>
  );
}

function TextAreaField({
  label, value, onChange, placeholder, hint,
}: {
  label: string; value: string;
  onChange: (v: string) => void;
  placeholder?: string; hint?: string;
}) {
  return (
    <div>
      <label className="block text-xs text-zinc-400 mb-1">{label}</label>
      {hint && <p className="text-[10px] text-zinc-500 mb-1">{hint}</p>}
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={5}
        placeholder={placeholder}
        className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 resize-y"
      />
    </div>
  );
}

function ComfyUISettings() {
  const workflows = useStore((s) => s.workflows);
  const loadingWorkflows = useStore((s) => s.loadingWorkflows);
  const loadWorkflows = useStore((s) => s.loadWorkflows);
  const toggleWorkflow = useStore((s) => s.toggleWorkflow);
  const [url, setUrl] = useState("http://localhost:8188");
  const [testResult, setTestResult] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  // The mapping session currently open in the panel, if any.
  const [mapping, setMapping] = useState<{
    workflowId: string;
    trigger: "upload" | "replace" | "manual" | "failure";
    context?: string | null;
  } | null>(null);

  const pendingWorkflowMapping = useStore((s) => s.pendingWorkflowMapping);
  const clearWorkflowMappingRequest = useStore((s) => s.clearWorkflowMappingRequest);

  useEffect(() => {
    fetch("/api/plugins/comfyui/config").then((r) => r.json()).then((c) => {
      if (c.baseUrl) setUrl(c.baseUrl);
    }).catch(() => {});
    loadWorkflows();
  }, [loadWorkflows]);

  // Consume an externally requested session (failed generation, etc.) once.
  useEffect(() => {
    if (!pendingWorkflowMapping) return;
    setMapping(pendingWorkflowMapping);
    clearWorkflowMappingRequest();
  }, [pendingWorkflowMapping, clearWorkflowMappingRequest]);

  const handleSaveUrl = async () => {
    await fetch("/api/plugins/comfyui/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseUrl: url }),
    });
  };

  const handleTest = async () => {
    setTestResult("Testing...");
    try {
      const res = await fetch("/api/plugins/comfyui/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: url }),
      });
      const data = await res.json();
      setTestResult(data.success ? "Connected!" : "Connection failed");
    } catch { setTestResult("Connection failed"); }
    setTimeout(() => setTestResult(null), 3000);
  };

  const handleUploadWorkflow = async () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      setUploading(true);
      try {
        const text = await file.text();
        const analysisRes = await fetch("/api/plugins/comfyui/analyze-workflow", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workflowJson: text }),
        });
        const analysis = await analysisRes.json();

        // The heuristic analysis still seeds the row so an unmapped workflow
        // behaves exactly as before; the mapping session then refines it.
        const created = await fetch("/api/plugins/comfyui/workflows", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: file.name.replace(/\.json$/, ""),
            workflowType: analysis.suggestedType,
            workflowJson: text,
            promptNodeId: analysis.promptNodeId,
            outputNodeId: analysis.outputNodeId,
            imageInputNodeId: analysis.imageInputNodeId,
            defaultCfg: analysis.cfg,
            isDefault: workflows.length === 0,
          }),
        }).then((r) => r.json());
        loadWorkflows();
        if (created?.id) setMapping({ workflowId: created.id, trigger: "upload" });
      } catch (err) {
        console.error("Workflow upload failed:", err);
      } finally {
        setUploading(false);
      }
    };
    input.click();
  };

  const handleDeleteWorkflow = async (id: string) => {
    await fetch(`/api/plugins/comfyui/workflows/${id}`, { method: "DELETE" });
    loadWorkflows();
  };

  const handleToggleWorkflow = async (id: string, enabled: boolean) => {
    await toggleWorkflow(id, enabled);
  };

  const handleSetDefault = async (id: string) => {
    await fetch(`/api/plugins/comfyui/workflows/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isDefault: true }),
    });
    loadWorkflows();
  };

  const typeColors: Record<string, string> = {
    t2i: "bg-blue-600/30 text-blue-300",
    i2i: "bg-purple-600/30 text-purple-300",
    t2v: "bg-green-600/30 text-green-300",
    i2v: "bg-orange-600/30 text-orange-300",
    t2m: "bg-pink-600/30 text-pink-300",
    tts: "bg-teal-600/30 text-teal-300",
    ia2v: "bg-cyan-600/30 text-cyan-300",
    // VA types share a hue - they're the same capability with/without an image.
    t2va: "bg-indigo-600/30 text-indigo-300",
    i2va: "bg-indigo-600/30 text-indigo-300",
    // r2v also emits its own audio, but its input is a reference SET rather
    // than one frame, so it gets its own hue.
    r2v: "bg-fuchsia-600/30 text-fuchsia-300",
  };

  return (
    <div className="space-y-3">
      <div>
        <label className="block text-xs text-zinc-400 mb-1">ComfyUI Server URL</label>
        <div className="flex gap-2">
          <input
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onBlur={handleSaveUrl}
            placeholder="http://localhost:8188"
            className="flex-1 bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
          />
          <button onClick={handleTest} className="text-[10px] px-2 py-1 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300 shrink-0">
            Test
          </button>
        </div>
        {testResult && (
          <div className={`text-[10px] mt-1 ${testResult === "Connected!" ? "text-green-400" : testResult === "Testing..." ? "text-zinc-400" : "text-red-400"}`}>
            {testResult}
          </div>
        )}
      </div>

      <ComfyMcpCard />

      <div className="flex items-center justify-between">
        <span className="text-xs text-zinc-400">Workflows</span>
        <div className="flex items-center gap-2">
          <WorkflowCheckboxDropdown
            workflows={workflows}
            loading={loadingWorkflows}
            onToggle={handleToggleWorkflow}
            buttonClassName="flex items-center gap-1.5 rounded bg-zinc-800 px-2 py-1 text-[10px] text-zinc-300 hover:bg-zinc-700"
          />
          <button
            onClick={handleUploadWorkflow}
            disabled={uploading}
            className="text-[10px] px-2 py-0.5 rounded bg-blue-600/80 hover:bg-blue-500 text-white disabled:opacity-50"
          >
            {uploading ? "Uploading..." : "+ Upload JSON"}
          </button>
        </div>
      </div>

      {workflows.length === 0 ? (
        <div className="text-[10px] text-zinc-600 text-center py-3 bg-zinc-800/30 rounded">
          No workflows configured. Upload a ComfyUI workflow JSON to get started.
        </div>
      ) : (
        <div className="space-y-1.5">
          {workflows.map((wf) => (
            <div key={wf.id} className="bg-zinc-800/50 rounded px-2 py-1.5">
              <div className="flex items-center gap-2">
                <span className={`text-[9px] px-1.5 py-0.5 rounded shrink-0 ${typeColors[wf.workflowType] || "bg-zinc-700 text-zinc-400"}`}>
                  {wf.workflowType}
                </span>
                <span className="text-[10px] text-zinc-300 flex-1 truncate">{wf.name}</span>
                <MapStatusBadge status={wf.mapStatus} />
                <SkillBadge status={wf.skillStatus} hasSkill={!!wf.promptGuide?.trim()} />
                <button
                  onClick={() => setMapping({ workflowId: wf.id, trigger: "manual" })}
                  className="text-[9px] text-blue-400 hover:text-blue-300"
                  title="Open an interactive session to map this workflow's inputs"
                >
                  {wf.mapStatus === "confirmed" ? "re-map" : "map"}
                </button>
                <button
                  onClick={() => setEditingId(editingId === wf.id ? null : wf.id)}
                  className="text-[9px] text-zinc-500 hover:text-zinc-300"
                >
                  {editingId === wf.id ? "done" : "edit"}
                </button>
                {wf.isDefault ? (
                  <span className="text-[9px] text-yellow-400">default</span>
                ) : (
                  <button onClick={() => handleSetDefault(wf.id)} className="text-[9px] text-zinc-500 hover:text-zinc-300">
                    set default
                  </button>
                )}
                <button onClick={() => handleDeleteWorkflow(wf.id)} className="text-[9px] text-red-400 hover:text-red-300">
                  x
                </button>
              </div>
              {(wf.description || wf.usageNotes) && editingId !== wf.id && (
                <div className="text-[9px] text-zinc-500 mt-1 ml-1">{wf.description || wf.usageNotes}</div>
              )}
              {editingId === wf.id && (
                <WorkflowEditor
                  wfId={wf.id}
                  initial={{ ...wf, description: wf.description || "", postfix: wf.postfix || "", overrideBaseUrl: wf.overrideBaseUrl || "" }}
                  onSaved={loadWorkflows}
                  onRemap={() => setMapping({ workflowId: wf.id, trigger: "replace" })}
                />
              )}
            </div>
          ))}
        </div>
      )}

      {mapping && (
        <WorkflowMappingPanel
          workflowId={mapping.workflowId}
          trigger={mapping.trigger}
          context={mapping.context}
          onClose={() => setMapping(null)}
          onAccepted={loadWorkflows}
        />
      )}
    </div>
  );
}

/**
 * Surfaces the mapping state in the list. An unmapped workflow still renders
 * via the heuristics, so this is a nudge rather than an error - except that
 * "unmapped" is exactly the state in which a prompt can silently fail to inject.
 */
function MapStatusBadge({ status }: { status: string | null | undefined }) {
  if (status === "confirmed") {
    return <span className="text-[9px] px-1 py-0.5 rounded bg-emerald-600/20 text-emerald-400 shrink-0">mapped</span>;
  }
  if (status === "draft") {
    return <span className="text-[9px] px-1 py-0.5 rounded bg-amber-600/20 text-amber-400 shrink-0">draft</span>;
  }
  return <span className="text-[9px] px-1 py-0.5 rounded bg-zinc-700/40 text-zinc-500 shrink-0">unmapped</span>;
}

function WorkflowEditor({ wfId, initial, onSaved, onRemap }: {
  wfId: string;
  initial: { name: string; description: string; workflowType: string; postfix?: string; overrideBaseUrl?: string; trimEndFrames?: number | null };
  onSaved: () => void;
  onRemap: () => void;
}) {
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [workflowType, setWorkflowType] = useState(initial.workflowType);
  const [postfix, setPostfix] = useState(initial.postfix || "");
  const [overrideBaseUrl, setOverrideBaseUrl] = useState(initial.overrideBaseUrl || "");
  const [trimEndFrames, setTrimEndFrames] = useState<number>(initial.trimEndFrames ?? 0);
  const isVideoType = ["t2v", "i2v", "ia2v", "fflf", "t2va", "i2va", "r2v"].includes(workflowType);
  const [showJson, setShowJson] = useState(false);
  const [jsonValue, setJsonValue] = useState<string>("");
  const [jsonLoading, setJsonLoading] = useState(false);
  const [jsonSaving, setJsonSaving] = useState(false);
  const [jsonStatus, setJsonStatus] = useState<string | null>(null);

  const saveField = useCallback(async (data: Record<string, unknown>) => {
    await fetch(`/api/plugins/comfyui/workflows/${wfId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    onSaved();
  }, [wfId, onSaved]);

  const analyzeAndSaveJson = useCallback(async (jsonStr: string) => {
    const analysisRes = await fetch("/api/plugins/comfyui/analyze-workflow", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowJson: jsonStr }),
    });
    const analysis = await analysisRes.json();
    const res = await fetch(`/api/plugins/comfyui/workflows/${wfId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workflowJson: jsonStr,
        promptNodeId: analysis.promptNodeId,
        outputNodeId: analysis.outputNodeId,
        imageInputNodeId: analysis.imageInputNodeId,
        defaultCfg: analysis.cfg,
      }),
    });
    if (!res.ok) throw new Error("Save failed");
    onSaved();
  }, [wfId, onSaved]);

  const handleToggleJson = async () => {
    if (showJson) {
      setShowJson(false);
      return;
    }
    setJsonLoading(true);
    try {
      const res = await fetch(`/api/plugins/comfyui/workflows/${wfId}?t=${Date.now()}`);
      const wf = await res.json();
      setJsonValue(JSON.stringify(JSON.parse(wf.workflowJson || "{}"), null, 2));
      setShowJson(true);
      setJsonStatus(null);
    } catch {
      setJsonValue("{}");
      setShowJson(true);
    } finally {
      setJsonLoading(false);
    }
  };

  const handleSaveJson = async () => {
    setJsonStatus(null);
    try {
      JSON.parse(jsonValue);
    } catch {
      setJsonStatus("Invalid JSON");
      return;
    }
    setJsonSaving(true);
    try {
      await analyzeAndSaveJson(jsonValue);
      setJsonStatus("Saved");
      setTimeout(() => setJsonStatus((s) => s === "Saved" ? null : s), 2000);
    } catch {
      setJsonStatus("Save failed");
    } finally {
      setJsonSaving(false);
    }
  };

  const handleReplaceJson = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        JSON.parse(text);
        await analyzeAndSaveJson(text);
        if (showJson) {
          setJsonValue(JSON.stringify(JSON.parse(text), null, 2));
        }
        setJsonStatus("Replaced");
        setTimeout(() => setJsonStatus((s) => s === "Replaced" ? null : s), 2000);
        // New graph, so the confirmed map may no longer describe it - open a
        // session seeded with the old map so the agent revises rather than
        // starts over.
        onRemap();
      } catch (err) {
        setJsonStatus("Replace failed");
      }
    };
    input.click();
  };

  const inputCls = "w-full bg-zinc-900 text-zinc-200 text-[10px] px-1.5 py-1 rounded border border-zinc-700 focus:outline-none focus:border-blue-500";

  return (
    <div className="mt-2 space-y-1.5">
      <div>
        <label className="text-[9px] text-zinc-500 block mb-0.5">Name</label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => saveField({ name })}
          className={inputCls}
        />
      </div>
      <div>
        <label className="text-[9px] text-zinc-500 block mb-0.5">Description (shown to AI agent)</label>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          onBlur={() => saveField({ description })}
          rows={2}
          placeholder="e.g., Best for cinematic 5-second clips at 720p."
          className={`${inputCls} resize-none`}
        />
      </div>
      <div>
        <label className="text-[9px] text-zinc-500 block mb-0.5">Type</label>
        <select
          value={workflowType}
          onChange={(e) => { setWorkflowType(e.target.value); saveField({ workflowType: e.target.value }); }}
          className={inputCls}
        >
          <option value="t2v">Text to Video (t2v)</option>
          <option value="i2v">Image to Video (i2v)</option>
          <option value="fflf">First Frame + Last Frame to Video (fflf)</option>
          <option value="t2i">Text to Image (t2i)</option>
          <option value="i2i">Image to Image (i2i)</option>
          <option value="t2m">Text to Music (t2m)</option>
          <option value="tts">Text to Speech (tts)</option>
          <option value="ia2v">Image+Audio to Video (ia2v)</option>
          <option value="t2va">Text to Video+Audio (t2va)</option>
          <option value="i2va">Image to Video+Audio (i2va)</option>
          <option value="r2v">References to Video+Audio (r2v)</option>
        </select>
      </div>
      <div>
        <label className="text-[9px] text-zinc-500 block mb-0.5">Prompt Postfix</label>
        <input
          type="text"
          value={postfix}
          onChange={(e) => setPostfix(e.target.value)}
          onBlur={() => saveField({ postfix })}
          placeholder="Style suffix appended to all prompts"
          className={inputCls}
        />
      </div>
      <div>
        <label className="text-[9px] text-zinc-500 block mb-0.5">Override Server URL (optional)</label>
        <input
          type="text"
          value={overrideBaseUrl}
          onChange={(e) => setOverrideBaseUrl(e.target.value)}
          onBlur={() => saveField({ overrideBaseUrl: overrideBaseUrl.trim() || null })}
          placeholder="Leave blank to use the global ComfyUI URL"
          className={inputCls}
        />
      </div>
      {isVideoType && (
        <div>
          <label className="text-[9px] text-zinc-500 block mb-0.5">Trim End Frames</label>
          <input
            type="number"
            min={0}
            value={trimEndFrames}
            onChange={(e) => setTrimEndFrames(Math.max(0, parseInt(e.target.value) || 0))}
            onBlur={() => saveField({ trimEndFrames })}
            placeholder="0"
            className={inputCls}
          />
          <div className="text-[9px] text-zinc-600 mt-0.5">Drops the last N frames after generation. Useful for models that produce garbage frames at the tail.</div>
        </div>
      )}
      <div className="flex items-center gap-2 pt-1">
        <button
          onClick={handleReplaceJson}
          className="text-[9px] px-2 py-1 rounded bg-zinc-700 text-zinc-300 hover:bg-zinc-600"
        >
          Replace JSON File
        </button>
        <button
          onClick={onRemap}
          className="text-[9px] px-2 py-1 rounded bg-blue-600/70 text-white hover:bg-blue-500"
          title="Re-run the interactive mapping session against the current JSON"
        >
          Re-map inputs
        </button>
        <button
          onClick={handleToggleJson}
          disabled={jsonLoading}
          className="text-[9px] px-2 py-1 rounded bg-zinc-700 text-zinc-300 hover:bg-zinc-600 disabled:opacity-50"
        >
          {jsonLoading ? "Loading..." : showJson ? "Hide JSON" : "Edit JSON"}
        </button>
        {jsonStatus && (
          <span className={`text-[9px] ${jsonStatus === "Saved" || jsonStatus === "Replaced" ? "text-green-400" : "text-red-400"}`}>
            {jsonStatus}
          </span>
        )}
      </div>
      <WorkflowSkillSection wfId={wfId} onChanged={onSaved} />
      {showJson && (
        <div className="mt-1.5">
          <textarea
            value={jsonValue}
            onChange={(e) => { setJsonValue(e.target.value); setJsonStatus(null); }}
            spellCheck={false}
            rows={16}
            className="w-full bg-zinc-950 text-zinc-300 text-[10px] font-mono px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 resize-y"
          />
          <div className="flex items-center gap-2 mt-1">
            <button
              onClick={handleSaveJson}
              disabled={jsonSaving}
              className="text-[9px] px-2 py-1 rounded bg-blue-600/80 hover:bg-blue-500 text-white disabled:opacity-50"
            >
              {jsonSaving ? "Saving..." : "Save JSON"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

