import { useState, useEffect, useCallback } from "react";
import { api } from "../api/client";
import { useStore } from "../store";
import type { ExternalAgentConnection, ExternalAgentMode, ExternalAgentReveal, ExternalAgentsInfo } from "../types";

/**
 * External agent connections tab. Like MCPSettings this talks to its own API
 * (/api/external-agents) directly, so changes apply immediately rather than
 * through the modal's Save cycle. Each connection is a bearer token an outside
 * MCP client (Claude Code, Cursor, a custom agent) uses against the /mcp
 * endpoint, with a capability mode:
 * - tools: the editor's direct tool set (timeline, generation, export)
 * - agent: drive the in-app chat agent as a subagent (send messages, watch
 *   runs, fetch generated videos)
 * - both: everything
 */

const MODE_LABELS: Record<ExternalAgentMode, string> = {
  tools: "Direct tools",
  agent: "Agent interface",
  both: "Both",
};

const MODE_BADGE_COLORS: Record<ExternalAgentMode, string> = {
  tools: "bg-blue-900/60 text-blue-300",
  agent: "bg-purple-900/60 text-purple-300",
  both: "bg-emerald-900/60 text-emerald-300",
};

const inputClass =
  "w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500";

export function ExternalAgentsSettings() {
  const [connections, setConnections] = useState<ExternalAgentConnection[]>([]);
  const [info, setInfo] = useState<ExternalAgentsInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const settings = useStore((s) => s.settings);
  const updateSettings = useStore((s) => s.updateSettings);
  const lanSetting = settings.externalAgentsLanEnabled === "true";

  const refresh = useCallback(async () => {
    try {
      const [rows, infoRes] = await Promise.all([api.listExternalAgents(), api.getExternalAgentsInfo()]);
      setConnections(rows);
      setInfo(infoRes);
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

  const toggle = async (conn: ExternalAgentConnection) => {
    setBusy(true);
    try {
      await api.updateExternalAgent(conn.id, { enabled: !conn.enabled });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const remove = async (conn: ExternalAgentConnection) => {
    if (!window.confirm(`Remove connection "${conn.name}"? Its token stops working immediately.`)) return;
    setBusy(true);
    try {
      await api.deleteExternalAgent(conn.id);
      if (expandedId === conn.id) setExpandedId(null);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const toggleLan = async () => {
    await updateSettings({ externalAgentsLanEnabled: lanSetting ? "false" : "true" });
    await refresh();
  };

  return (
    <div className="space-y-3">
      <p className="text-[10px] text-zinc-500 mb-1">
        Let external agents (Claude Code, Claude Desktop, Cursor, custom MCP clients) connect to this
        app over MCP. Create a connection, pick what it can do, and paste the config snippet into the
        agent. "Direct tools" exposes the editor's own tools; "Agent interface" lets the external agent
        drive this app's chat agent as a subagent: send messages and images, watch runs, and fetch the
        videos it produces. Changes apply immediately.
      </p>

      {error && <p className="text-[10px] text-red-400">{error}</p>}
      {loading && <p className="text-[10px] text-zinc-500">Loading…</p>}

      {!loading && connections.length === 0 && (
        <p className="text-xs text-zinc-500 italic">No external agent connections configured.</p>
      )}

      <div className="space-y-2">
        {connections.map((conn) => (
          <div key={conn.id} className="border border-zinc-800 rounded p-2.5 space-y-1.5">
            <div className="flex items-center gap-2">
              <span
                className={`inline-block w-1.5 h-1.5 rounded-full ${conn.enabled ? "bg-green-500" : "bg-zinc-600"}`}
                title={conn.enabled ? "Enabled" : "Disabled"}
              />
              <span className="text-xs text-zinc-200 font-medium">{conn.name}</span>
              <span className={`text-[9px] px-1.5 py-0.5 rounded ${MODE_BADGE_COLORS[conn.mode]}`}>
                {MODE_LABELS[conn.mode]}
              </span>
              <span className="text-[10px] text-zinc-500 truncate flex-1">
                {conn.lastUsedAt ? `Last used ${new Date(conn.lastUsedAt).toLocaleString()}` : "Never used"}
              </span>
              <button
                onClick={() => setExpandedId(expandedId === conn.id ? null : conn.id)}
                className="text-[10px] px-2 py-0.5 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300"
              >
                {expandedId === conn.id ? "Hide info" : "Connection info"}
              </button>
              <button
                onClick={() => toggle(conn)}
                disabled={busy}
                className="text-[10px] px-2 py-0.5 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300 disabled:opacity-50"
              >
                {conn.enabled ? "Disable" : "Enable"}
              </button>
              <button
                onClick={() => remove(conn)}
                disabled={busy}
                className="text-[10px] px-2 py-0.5 rounded bg-zinc-700 hover:bg-red-800 text-zinc-300 disabled:opacity-50"
              >
                Remove
              </button>
            </div>
            {expandedId === conn.id && <ConnectionInfo connectionId={conn.id} />}
          </div>
        ))}
      </div>

      {showAdd ? (
        <AddConnectionForm
          busy={busy}
          onCancel={() => setShowAdd(false)}
          onAdd={async (data) => {
            setBusy(true);
            try {
              const created = await api.createExternalAgent(data);
              setShowAdd(false);
              await refresh();
              setExpandedId(created.id);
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
          Add Connection
        </button>
      )}

      <div className="border-t border-zinc-800 pt-3 mt-2 space-y-1.5">
        <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
          <input type="checkbox" checked={lanSetting} onChange={toggleLan} className="accent-blue-600" />
          Allow connections from other machines on your network
        </label>
        <p className="text-[10px] text-zinc-500">
          Restart the app to apply. When enabled, the server listens on your LAN address: anyone on
          your network with a connection token can control the editor, and media files are served
          without auth (unguessable names, but not secret). Everything else stays localhost-only.
        </p>
        {info && info.lanEnabled && info.lanAddresses.length > 0 && (
          <p className="text-[10px] text-zinc-500">
            LAN addresses: {info.lanAddresses.map((a) => `http://${a}:${info.port}/mcp`).join(", ")}
          </p>
        )}
        {info && info.port !== 3084 && (
          <p className="text-[10px] text-amber-400/80">
            Running on port {info.port} instead of the usual 3084 (something else had it). Saved agent
            configs may need their URL updated; the snippets below always use the current port.
          </p>
        )}
      </div>
    </div>
  );
}

function CopyRow({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };
  return (
    <div>
      <div className="flex items-center justify-between mb-0.5">
        <span className="text-[10px] text-zinc-400">{label}</span>
        <button
          onClick={copy}
          className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre
        className={`bg-zinc-950 border border-zinc-800 rounded px-2 py-1.5 text-[10px] text-zinc-300 overflow-x-auto whitespace-pre-wrap break-all ${mono ? "font-mono" : ""}`}
      >
        {value}
      </pre>
    </div>
  );
}

function ConnectionInfo({ connectionId }: { connectionId: string }) {
  const [reveal, setReveal] = useState<ExternalAgentReveal | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .revealExternalAgent(connectionId)
      .then((r) => {
        if (!cancelled) setReveal(r);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId]);

  if (error) return <p className="text-[10px] text-red-400">{error}</p>;
  if (!reveal) return <p className="text-[10px] text-zinc-500">Loading…</p>;

  return (
    <div className="space-y-2 pt-1">
      <CopyRow label="MCP URL" value={reveal.url} />
      {reveal.urls.length > 1 && <CopyRow label="LAN URLs" value={reveal.urls.slice(1).join("\n")} />}
      <CopyRow label="Token" value={reveal.token} />
      <CopyRow label="Claude Code" value={reveal.snippets.claudeCode} />
      <CopyRow label="Claude Desktop (claude_desktop_config.json)" value={reveal.snippets.claudeDesktop} />
      <CopyRow label="Cursor (mcp.json)" value={reveal.snippets.cursor} />
      <p className="text-[10px] text-zinc-500">
        Long operations (exports, video generation) can exceed a client's default tool timeout; in
        Claude Code, set the MCP_TIMEOUT environment variable if calls get cut off.
      </p>
    </div>
  );
}

function AddConnectionForm({
  busy,
  onAdd,
  onCancel,
}: {
  busy: boolean;
  onAdd: (data: { name: string; mode: ExternalAgentMode }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState<ExternalAgentMode>("both");
  const [formError, setFormError] = useState<string | null>(null);

  const submit = () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError("Name is required.");
      return;
    }
    setFormError(null);
    onAdd({ name: trimmedName, mode });
  };

  return (
    <div className="border border-zinc-700 rounded p-3 space-y-2">
      <div>
        <label className="block text-xs text-zinc-400 mb-1">Name</label>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. claude-code"
          className={inputClass}
        />
      </div>
      <div>
        <label className="block text-xs text-zinc-400 mb-1">Capabilities</label>
        <select value={mode} onChange={(e) => setMode(e.target.value as ExternalAgentMode)} className={inputClass}>
          <option value="both">Both: direct tools and agent interface</option>
          <option value="tools">Direct tools: the agent edits the timeline itself</option>
          <option value="agent">Agent interface: drive this app's chat agent as a subagent</option>
        </select>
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
          Create Connection
        </button>
      </div>
    </div>
  );
}
