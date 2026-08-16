import { useState, useEffect, useCallback } from "react";
import { api } from "../api/client";
import type { McpServerInfo } from "../types";

/**
 * MCP server management tab. Unlike the key/value settings tabs this talks to
 * /api/mcp-servers directly (its own table + live connection state), so
 * changes apply immediately rather than through the modal's Save cycle -
 * mirroring how ComfyUISettings works.
 */
export function MCPSettings() {
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAdd, setShowAdd] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setServers(await api.listMcpServers());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const toggle = async (s: McpServerInfo) => {
    setBusy(true);
    try {
      await api.updateMcpServer(s.id, { enabled: !s.enabled });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const remove = async (s: McpServerInfo) => {
    if (!window.confirm(`Remove MCP server "${s.name}"? Its tools will no longer be available to the agent.`)) return;
    setBusy(true);
    try {
      await api.deleteMcpServer(s.id);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-[10px] text-zinc-500 mb-1">
        MCP (Model Context Protocol) servers add extra tools the agent can call - image generators,
        search providers, custom integrations. Each server is a local command this app launches and
        talks to over stdio. Changes apply immediately.
      </p>

      {error && <p className="text-[10px] text-red-400">{error}</p>}
      {loading && <p className="text-[10px] text-zinc-500">Loading…</p>}

      {!loading && servers.length === 0 && (
        <p className="text-xs text-zinc-500 italic">No MCP servers configured.</p>
      )}

      <div className="space-y-2">
        {servers.map((s) => (
          <div key={s.id} className="border border-zinc-800 rounded p-2.5 space-y-1.5">
            <div className="flex items-center gap-2">
              <span
                className={`inline-block w-1.5 h-1.5 rounded-full ${
                  s.connected ? "bg-green-500" : s.enabled ? "bg-amber-500" : "bg-zinc-600"
                }`}
                title={s.connected ? "Connected" : s.enabled ? "Enabled but not connected" : "Disabled"}
              />
              <span className="text-xs text-zinc-200 font-medium">{s.name}</span>
              <span className="text-[10px] text-zinc-500 truncate flex-1">
                {s.command} {s.args.join(" ")}
              </span>
              <button
                onClick={() => toggle(s)}
                disabled={busy}
                className="text-[10px] px-2 py-0.5 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300 disabled:opacity-50"
              >
                {s.enabled ? "Disable" : "Enable"}
              </button>
              <button
                onClick={() => remove(s)}
                disabled={busy}
                className="text-[10px] px-2 py-0.5 rounded bg-zinc-700 hover:bg-red-800 text-zinc-300 disabled:opacity-50"
              >
                Remove
              </button>
            </div>
            {s.enabled && !s.connected && (
              <p className="text-[10px] text-amber-400/80">
                Not connected - check that the command exists and runs. It is retried on app restart.
              </p>
            )}
            {s.connected && s.tools && s.tools.length > 0 && (
              <p className="text-[10px] text-zinc-500">
                Tools: {s.tools.map((t) => t.name).join(", ")}
              </p>
            )}
          </div>
        ))}
      </div>

      {showAdd ? (
        <AddServerForm
          busy={busy}
          onCancel={() => setShowAdd(false)}
          onAdd={async (data) => {
            setBusy(true);
            try {
              await api.addMcpServer(data);
              setShowAdd(false);
              await refresh();
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            } finally {
              setBusy(false);
            }
          }}
        />
      ) : (
        <button
          onClick={() => setShowAdd(true)}
          className="text-xs px-3 py-1.5 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300"
        >
          Add MCP Server
        </button>
      )}
    </div>
  );
}

function AddServerForm({
  busy,
  onAdd,
  onCancel,
}: {
  busy: boolean;
  onAdd: (data: { name: string; command: string; args: string[]; env: Record<string, string> }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [commandLine, setCommandLine] = useState("");
  const [envText, setEnvText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const submit = () => {
    const trimmedName = name.trim();
    const parts = commandLine.trim().split(/\s+/).filter(Boolean);
    if (!trimmedName || parts.length === 0) {
      setFormError("Name and command are required.");
      return;
    }
    const env: Record<string, string> = {};
    for (const line of envText.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) {
        setFormError(`Environment line "${t}" is not KEY=value.`);
        return;
      }
      env[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
    setFormError(null);
    onAdd({ name: trimmedName, command: parts[0], args: parts.slice(1), env });
  };

  return (
    <div className="border border-zinc-700 rounded p-3 space-y-2">
      <div>
        <label className="block text-xs text-zinc-400 mb-1">Name</label>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. image-tools"
          className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
        />
      </div>
      <div>
        <label className="block text-xs text-zinc-400 mb-1">Command</label>
        <input
          value={commandLine}
          onChange={(e) => setCommandLine(e.target.value)}
          placeholder="e.g. npx -y @some/mcp-server --flag"
          className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 font-mono"
        />
        <p className="text-[10px] text-zinc-500 mt-1">The full command line; arguments are split on spaces.</p>
      </div>
      <div>
        <label className="block text-xs text-zinc-400 mb-1">Environment variables (optional)</label>
        <textarea
          value={envText}
          onChange={(e) => setEnvText(e.target.value)}
          rows={3}
          placeholder={"API_KEY=sk-...\nONE_PER_LINE=value"}
          className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 resize-y font-mono"
        />
      </div>
      {formError && <p className="text-[10px] text-red-400">{formError}</p>}
      <div className="flex gap-2 justify-end">
        <button onClick={onCancel} className="text-xs px-3 py-1.5 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300">
          Cancel
        </button>
        <button
          onClick={submit}
          disabled={busy}
          className="text-xs px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50"
        >
          Add Server
        </button>
      </div>
    </div>
  );
}
