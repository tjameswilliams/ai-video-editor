import { useState } from "react";
import { useStore } from "../../store";

export function SidebarPane() {
  const projects = useStore((s) => s.projects);
  const project = useStore((s) => s.project);
  const loadProject = useStore((s) => s.loadProject);
  const createProject = useStore((s) => s.createProject);
  const deleteProject = useStore((s) => s.deleteProject);
  const [newName, setNewName] = useState("");

  const handleCreate = async () => {
    if (!newName.trim()) return;
    await createProject(newName.trim());
    setNewName("");
  };

  return (
    <div className="h-full flex flex-col p-3 text-sm">
      <div className="font-semibold text-zinc-400 mb-2 text-xs uppercase tracking-wider">Projects</div>

      <div className="flex gap-1 mb-3">
        <input
          type="text"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && handleCreate()}
          placeholder="New project..."
          className="flex-1 bg-zinc-800 text-zinc-200 text-xs px-2 py-1 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
        />
        <button
          onClick={handleCreate}
          className="text-xs px-2 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white"
        >
          +
        </button>
      </div>

      <div className="flex-1 overflow-y-auto space-y-1">
        {projects.map((p) => (
          <div
            key={p.id}
            className={`flex items-center justify-between px-2 py-1.5 rounded cursor-pointer text-xs ${
              project?.id === p.id ? "bg-zinc-700 text-white" : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            }`}
            onClick={() => loadProject(p.id)}
          >
            <span className="truncate">{p.name}</span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                if (confirm(`Delete "${p.name}"?`)) deleteProject(p.id);
              }}
              className="text-zinc-500 hover:text-red-400 ml-1"
            >
              x
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
