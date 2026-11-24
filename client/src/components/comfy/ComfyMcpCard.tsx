import { useCallback, useEffect, useState } from "react";

/**
 * The first-party ComfyUI MCP server: Comfy's official comfy-mcp package, run
 * on this machine with uvx and pointed at the ComfyUI URL above. When it is
 * on, the chat agent can reach ComfyUI's own tool set (templates, model and
 * node search, workflow validation, job control) through comfy_mcp_* tools.
 */

interface ComfyMcpState {
  id: string;
  name: string;
  enabled: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  allowAdminTools: boolean;
  status: "connecting" | "connected" | "error" | "disabled";
  error?: string;
  toolCount: number;
}

const btn = "text-[9px] px-2 py-1 rounded bg-zinc-700 text-zinc-300 hover:bg-zinc-600 disabled:opacity-50";
const inputCls = "w-full bg-zinc-900 text-zinc-200 text-[10px] px-1.5 py-1 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 font-mono";

export function ComfyMcpCard() {
  const [state, setState] = useState<ComfyMcpState | null>(null);
  const [command, setCommand] = useState("");
  const [comfyUrl, setComfyUrl] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);

  const apply = useCallback((next: ComfyMcpState) => {
    setState(next);
    setCommand([next.command, ...next.args].join(" "));
    setComfyUrl(next.env.COMFYUI_URL ?? "");
  }, []);

  const load = useCallback(async () => {
    const res = await fetch("/api/plugins/comfyui/mcp").catch(() => null);
    if (res?.ok) apply(await res.json());
  }, [apply]);

  useEffect(() => { void load(); }, [load]);

  // The first connect downloads comfy-mcp through uvx; poll until it settles.
  useEffect(() => {
    if (state?.status !== "connecting") return;
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [state?.status, load]);

  const update = async (body: Record<string, unknown>) => {
    const res = await fetch("/api/plugins/comfyui/mcp", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) apply(await res.json());
  };

  const saveCommand = async () => {
    if (!state) return;
    const parts = command.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return;
    const env = { ...state.env };
    if (comfyUrl.trim()) env.COMFYUI_URL = comfyUrl.trim();
    else delete env.COMFYUI_URL;
    if (parts[0] === state.command && parts.slice(1).join(" ") === state.args.join(" ") && env.COMFYUI_URL === state.env.COMFYUI_URL) return;
    await update({ command: parts[0], args: parts.slice(1), env });
  };

  const reconnect = async () => {
    const res = await fetch("/api/plugins/comfyui/mcp/reconnect", { method: "POST" });
    if (res.ok) apply(await res.json());
  };

  if (!state) return null;

  const statusCls = state.status === "connected" ? "text-emerald-400"
    : state.status === "error" ? "text-red-400"
    : state.status === "connecting" ? "text-amber-400" : "text-zinc-500";
  const statusText = state.status === "connected" ? `connected, ${state.toolCount} tools`
    : state.status === "connecting" ? "connecting (the first start downloads comfy-mcp)"
    : state.status;

  return (
    <div className="bg-zinc-800/50 rounded px-2 py-2 space-y-1.5">
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-2 text-xs text-zinc-300 select-none cursor-pointer flex-1">
          <input
            type="checkbox"
            checked={state.enabled}
            onChange={(e) => void update({ enabled: e.target.checked })}
            className="accent-blue-500"
          />
          ComfyUI MCP server
        </label>
        <span className={`text-[9px] ${statusCls}`}>{statusText}</span>
        {state.enabled && <button onClick={() => void reconnect()} className={btn}>Reconnect</button>}
      </div>
      <div className="text-[9px] text-zinc-500">
        Lets the agent use ComfyUI's own MCP tools (templates, model and node search, workflow validation, job control) when no registered workflow covers a task. Turning it on runs Comfy's <span className="font-mono">comfy-mcp</span> package on this machine, downloaded with <span className="font-mono">uvx</span> the first time.
      </div>
      {state.status === "error" && state.error && (
        <div className="text-[9px] text-red-400 break-words">{state.error}</div>
      )}
      <label className="flex items-center gap-2 text-[10px] text-zinc-400 select-none cursor-pointer">
        <input
          type="checkbox"
          checked={state.allowAdminTools}
          onChange={(e) => void update({ allowAdminTools: e.target.checked })}
          className="accent-blue-500"
        />
        Allow admin tools (install nodes, download models, restart ComfyUI, partner API credits)
      </label>
      <button onClick={() => setShowAdvanced(!showAdvanced)} className="text-[9px] text-zinc-500 hover:text-zinc-300">
        {showAdvanced ? "Hide command" : "Edit command"}
      </button>
      {showAdvanced && (
        <div className="space-y-1.5">
          <div>
            <label className="text-[9px] text-zinc-500 block mb-0.5">Command</label>
            <input value={command} onChange={(e) => setCommand(e.target.value)} onBlur={() => void saveCommand()} className={inputCls} spellCheck={false} />
            <div className="text-[9px] text-zinc-600 mt-0.5">Runs on this machine. To run it on the GPU machine itself, use e.g. <span className="font-mono">ssh gpu-box comfy-mcp</span> and clear the URL below.</div>
          </div>
          <div>
            <label className="text-[9px] text-zinc-500 block mb-0.5">COMFYUI_URL</label>
            <input value={comfyUrl} onChange={(e) => setComfyUrl(e.target.value)} onBlur={() => void saveCommand()} className={inputCls} spellCheck={false} />
            <div className="text-[9px] text-zinc-600 mt-0.5">Follows the ComfyUI Server URL setting automatically while set.</div>
          </div>
        </div>
      )}
    </div>
  );
}
