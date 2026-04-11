import { useState, useRef, useCallback } from "react";
import { useStore } from "../../store";
import type { Folder, Project } from "../../types";
import { AssetBrowser } from "./AssetBrowser";

export function SidebarPane() {
  const projects = useStore((s) => s.projects);
  const project = useStore((s) => s.project);
  const loadProject = useStore((s) => s.loadProject);
  const createProject = useStore((s) => s.createProject);
  const deleteProject = useStore((s) => s.deleteProject);
  const folders = useStore((s) => s.folders);
  const collapsedFolders = useStore((s) => s.collapsedFolders);
  const createFolder = useStore((s) => s.createFolder);
  const deleteFolder = useStore((s) => s.deleteFolder);
  const updateFolder = useStore((s) => s.updateFolder);
  const toggleFolderCollapsed = useStore((s) => s.toggleFolderCollapsed);
  const moveProjectToFolder = useStore((s) => s.moveProjectToFolder);

  const [sidebarTab, setSidebarTab] = useState<"projects" | "assets">("projects");
  const [newName, setNewName] = useState("");
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [editingFolderName, setEditingFolderName] = useState("");
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; folderId: string } | null>(null);
  const dragData = useRef<{ type: "project"; id: string } | null>(null);

  const handleCreate = async () => {
    if (!newName.trim()) return;
    await createProject(newName.trim());
    setNewName("");
  };

  const handleCreateFolder = async () => {
    await createFolder("New Folder");
  };

  const startRenamingFolder = useCallback((id: string) => {
    const folder = useStore.getState().folders.find((f) => f.id === id);
    if (!folder) return;
    setContextMenu(null);
    setEditingFolderId(folder.id);
    setEditingFolderName(folder.name);
  }, []);

  const finishRenamingFolder = async () => {
    if (editingFolderId && editingFolderName.trim()) {
      await updateFolder(editingFolderId, { name: editingFolderName.trim() });
    }
    setEditingFolderId(null);
    setEditingFolderName("");
  };

  const handleFolderContextMenu = (e: React.MouseEvent, folderId: string) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, folderId });
  };

  // Drag handlers
  const onDragStart = (e: React.DragEvent, projectId: string) => {
    dragData.current = { type: "project", id: projectId };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", projectId);
  };

  const onDragOver = (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDragOverId(targetId);
  };

  const onDragLeave = () => {
    setDragOverId(null);
  };

  const onDrop = async (e: React.DragEvent, folderId: string | null) => {
    e.preventDefault();
    setDragOverId(null);
    if (dragData.current?.type === "project") {
      await moveProjectToFolder(dragData.current.id, folderId);
    }
    dragData.current = null;
  };

  // Group projects by folder
  const rootProjects = projects.filter((p) => !p.folderId);
  const projectsByFolder = new Map<string, Project[]>();
  for (const p of projects) {
    if (p.folderId) {
      const list = projectsByFolder.get(p.folderId) || [];
      list.push(p);
      projectsByFolder.set(p.folderId, list);
    }
  }

  // Only top-level folders (no nesting for now)
  const topFolders = folders.filter((f) => !f.parentId);

  const renderProject = (p: Project) => (
    <div
      key={p.id}
      draggable
      onDragStart={(e) => onDragStart(e, p.id)}
      className={`flex items-center justify-between px-2 py-1.5 rounded cursor-pointer text-xs group ${
        project?.id === p.id
          ? "bg-zinc-700 text-white"
          : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
      }`}
      onClick={() => loadProject(p.id)}
    >
      <span className="truncate">{p.name}</span>
      <button
        onClick={(e) => {
          e.stopPropagation();
          if (confirm(`Delete "${p.name}"?`)) deleteProject(p.id);
        }}
        className="text-zinc-500 hover:text-red-400 ml-1 opacity-0 group-hover:opacity-100"
      >
        x
      </button>
    </div>
  );

  return (
    <div className="h-full flex flex-col text-sm">
      {/* Tab bar */}
      <div className="flex border-b border-zinc-700 shrink-0">
        <button
          onClick={() => setSidebarTab("projects")}
          className={`flex-1 py-1.5 text-xs font-medium ${
            sidebarTab === "projects"
              ? "text-zinc-200 border-b-2 border-blue-500"
              : "text-zinc-500 hover:text-zinc-300"
          }`}
        >
          Projects
        </button>
        <button
          onClick={() => setSidebarTab("assets")}
          className={`flex-1 py-1.5 text-xs font-medium ${
            sidebarTab === "assets"
              ? "text-zinc-200 border-b-2 border-blue-500"
              : "text-zinc-500 hover:text-zinc-300"
          }`}
        >
          Assets
        </button>
      </div>

      {sidebarTab === "assets" ? (
        <AssetBrowser />
      ) : (
      <div className="flex-1 flex flex-col p-3 overflow-hidden">
      <div className="flex items-center justify-between mb-2">
        <div className="font-semibold text-zinc-400 text-xs uppercase tracking-wider">
          Projects
        </div>
        <button
          onClick={handleCreateFolder}
          className="text-zinc-500 hover:text-zinc-300 text-xs px-1"
          title="New folder"
        >
          + Folder
        </button>
      </div>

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

      <div
        className="flex-1 overflow-y-auto space-y-1"
        onClick={() => setContextMenu(null)}
      >
        {/* Folders */}
        {topFolders.map((folder) => {
          const isCollapsed = collapsedFolders.has(folder.id);
          const folderProjects = projectsByFolder.get(folder.id) || [];
          const isDragOver = dragOverId === folder.id;

          return (
            <div key={folder.id}>
              <div
                className={`flex items-center px-2 py-1.5 rounded text-xs group cursor-pointer select-none ${
                  isDragOver
                    ? "bg-blue-600/20 border border-blue-500/50"
                    : "text-zinc-300 hover:bg-zinc-800"
                }`}
                onDragOver={(e) => onDragOver(e, folder.id)}
                onDragLeave={onDragLeave}
                onDrop={(e) => onDrop(e, folder.id)}
                onClick={() => toggleFolderCollapsed(folder.id)}
                onContextMenu={(e) => handleFolderContextMenu(e, folder.id)}
              >
                <span className="mr-1 text-zinc-500 w-3 text-center select-none">
                  {isCollapsed ? "\u25B6" : "\u25BC"}
                </span>
                <span className="mr-1.5 text-zinc-500">
                  {isCollapsed ? "\uD83D\uDCC1" : "\uD83D\uDCC2"}
                </span>
                {editingFolderId === folder.id ? (
                  <input
                    autoFocus
                    value={editingFolderName}
                    onChange={(e) => setEditingFolderName(e.target.value)}
                    onBlur={finishRenamingFolder}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") finishRenamingFolder();
                      if (e.key === "Escape") {
                        setEditingFolderId(null);
                        setEditingFolderName("");
                      }
                    }}
                    onClick={(e) => e.stopPropagation()}
                    className="flex-1 bg-zinc-700 text-zinc-200 text-xs px-1 py-0 rounded border border-zinc-600 focus:outline-none focus:border-blue-500"
                  />
                ) : (
                  <span className="flex-1 truncate">{folder.name}</span>
                )}
                <span className="text-zinc-600 text-[10px] ml-1">
                  {folderProjects.length}
                </span>
              </div>
              {!isCollapsed && (
                <div className="ml-4 space-y-0.5 mt-0.5">
                  {folderProjects.length === 0 && (
                    <div className="text-zinc-600 text-[10px] px-2 py-1 italic">
                      Drop projects here
                    </div>
                  )}
                  {folderProjects.map(renderProject)}
                </div>
              )}
            </div>
          );
        })}

        {/* Root-level projects (not in any folder) */}
        <div
          className={`space-y-0.5 ${
            dragOverId === "__root" ? "bg-blue-600/10 rounded" : ""
          }`}
          onDragOver={(e) => onDragOver(e, "__root")}
          onDragLeave={onDragLeave}
          onDrop={(e) => onDrop(e, null)}
        >
          {rootProjects.map(renderProject)}
        </div>
      </div>

      {/* Context menu */}
      {contextMenu && (
        <div
          className="fixed z-50 bg-zinc-800 border border-zinc-700 rounded shadow-lg py-1 min-w-[140px] text-xs"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
          onMouseLeave={() => setContextMenu(null)}
        >
          <button
            className="w-full text-left px-3 py-1.5 text-zinc-200 hover:bg-zinc-700"
            onClick={() => startRenamingFolder(contextMenu.folderId)}
          >
            Rename
          </button>
          <button
            className="w-full text-left px-3 py-1.5 text-red-400 hover:bg-zinc-700"
            onClick={() => {
              const folder = folders.find((f) => f.id === contextMenu.folderId);
              setContextMenu(null);
              if (folder && confirm(`Delete folder "${folder.name}"? Projects will be moved to root.`)) {
                deleteFolder(folder.id);
              }
            }}
          >
            Delete
          </button>
        </div>
      )}
      </div>
      )}
    </div>
  );
}
