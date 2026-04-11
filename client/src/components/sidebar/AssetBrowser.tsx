import { useState, useEffect, useCallback, useRef } from "react";
import { useStore } from "../../store";
import type { Asset } from "../../types";
import { api } from "../../api/client";

const TYPE_FILTERS = ["all", "image", "video", "audio", "tts"] as const;

const TYPE_ICONS: Record<string, string> = {
  image: "\u{1F5BC}",
  video: "\u{1F3AC}",
  audio: "\u{1F3B5}",
  tts: "\u{1F5E3}",
};

function formatAge(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function AssetBrowser() {
  const assets = useStore((s) => s.assets);
  const assetsLoading = useStore((s) => s.assetsLoading);
  const assetFilter = useStore((s) => s.assetFilter);
  const selectedAssetId = useStore((s) => s.selectedAssetId);
  const loadAssets = useStore((s) => s.loadAssets);
  const searchAssets = useStore((s) => s.searchAssets);
  const setAssetFilter = useStore((s) => s.setAssetFilter);
  const selectAsset = useStore((s) => s.selectAsset);
  const toggleAssetFavorite = useStore((s) => s.toggleAssetFavorite);
  const deleteAsset = useStore((s) => s.deleteAsset);
  const project = useStore((s) => s.project);

  const [searchText, setSearchText] = useState("");
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; assetId: string } | null>(null);
  const searchTimeout = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    if (project) loadAssets();
  }, [project?.id]);

  const handleSearchChange = useCallback((value: string) => {
    setSearchText(value);
    if (searchTimeout.current) clearTimeout(searchTimeout.current);
    searchTimeout.current = setTimeout(() => {
      if (value.trim()) {
        searchAssets(value.trim());
      } else {
        loadAssets();
      }
    }, 300);
  }, [searchAssets, loadAssets]);

  const handleTypeFilter = useCallback((type: string) => {
    setAssetFilter({ type: type === "all" ? undefined : type });
  }, [setAssetFilter]);

  const handleContextMenu = useCallback((e: React.MouseEvent, assetId: string) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, assetId });
  }, []);

  const selectedAsset = assets.find((a) => a.id === selectedAssetId);

  return (
    <div className="flex flex-col h-full" onClick={() => setContextMenu(null)}>
      {/* Search */}
      <div className="px-2 pt-2 pb-1">
        <input
          type="text"
          value={searchText}
          onChange={(e) => handleSearchChange(e.target.value)}
          placeholder="Search assets..."
          className="w-full px-2 py-1 text-xs bg-zinc-800 border border-zinc-700 rounded text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-zinc-500"
        />
      </div>

      {/* Type filters */}
      <div className="flex gap-1 px-2 pb-2 flex-wrap">
        {TYPE_FILTERS.map((t) => (
          <button
            key={t}
            onClick={() => handleTypeFilter(t)}
            className={`px-2 py-0.5 text-[10px] rounded ${
              (t === "all" && !assetFilter.type) || assetFilter.type === t
                ? "bg-blue-600 text-white"
                : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700"
            }`}
          >
            {t === "all" ? "All" : `${TYPE_ICONS[t] || ""} ${t.charAt(0).toUpperCase() + t.slice(1)}`}
          </button>
        ))}
      </div>

      {/* Asset grid */}
      <div className="flex-1 overflow-y-auto px-2">
        {assetsLoading ? (
          <div className="text-center text-zinc-500 text-xs py-4">Loading...</div>
        ) : assets.length === 0 ? (
          <div className="text-center text-zinc-500 text-xs py-4">
            {searchText ? "No matching assets" : "No assets yet. Generate images, videos, or audio to see them here."}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-1.5">
            {assets.map((asset) => (
              <AssetCard
                key={asset.id}
                asset={asset}
                selected={asset.id === selectedAssetId}
                onClick={() => selectAsset(asset.id === selectedAssetId ? null : asset.id)}
                onContextMenu={(e) => handleContextMenu(e, asset.id)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Selected asset details */}
      {selectedAsset && (
        <div className="border-t border-zinc-700 px-2 py-2 text-xs space-y-1 max-h-48 overflow-y-auto">
          <div className="font-medium text-zinc-200 truncate">{selectedAsset.fileName}</div>
          {selectedAsset.prompt && (
            <div className="text-zinc-400 line-clamp-2">{selectedAsset.prompt}</div>
          )}
          {selectedAsset.workflowName && (
            <div className="text-zinc-500">Workflow: {selectedAsset.workflowName}</div>
          )}
          {selectedAsset.seed != null && (
            <div className="text-zinc-500">Seed: {selectedAsset.seed}</div>
          )}
          <div className="text-zinc-500">{formatAge(selectedAsset.createdAt)}</div>
          <div className="flex gap-1 pt-1">
            <button
              onClick={() => toggleAssetFavorite(selectedAsset.id)}
              className={`px-2 py-0.5 rounded text-[10px] ${
                selectedAsset.favorite ? "bg-amber-600 text-white" : "bg-zinc-700 text-zinc-300 hover:bg-zinc-600"
              }`}
            >
              {selectedAsset.favorite ? "Favorited" : "Favorite"}
            </button>
            <button
              onClick={() => {
                if (confirm("Delete this asset?")) deleteAsset(selectedAsset.id);
              }}
              className="px-2 py-0.5 rounded text-[10px] bg-zinc-700 text-zinc-300 hover:bg-red-700"
            >
              Delete
            </button>
          </div>
        </div>
      )}

      {/* Context menu */}
      {contextMenu && (
        <div
          className="fixed z-50 bg-zinc-800 border border-zinc-600 rounded shadow-lg py-1 text-xs"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <button
            className="block w-full text-left px-3 py-1 hover:bg-zinc-700 text-zinc-200"
            onClick={() => {
              toggleAssetFavorite(contextMenu.assetId);
              setContextMenu(null);
            }}
          >
            Toggle favorite
          </button>
          <button
            className="block w-full text-left px-3 py-1 hover:bg-red-700 text-zinc-200"
            onClick={() => {
              if (confirm("Delete this asset?")) deleteAsset(contextMenu.assetId);
              setContextMenu(null);
            }}
          >
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

function AssetCard({
  asset,
  selected,
  onClick,
  onContextMenu,
}: {
  asset: Asset;
  selected: boolean;
  onClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  const isImage = asset.type === "image";
  const icon = TYPE_ICONS[asset.type] || "\u{1F4C4}";
  const promptSnippet = asset.prompt
    ? asset.prompt.length > 40 ? asset.prompt.slice(0, 40) + "..." : asset.prompt
    : asset.fileName;

  return (
    <div
      className={`rounded cursor-pointer overflow-hidden border ${
        selected ? "border-blue-500 bg-zinc-700" : "border-zinc-700 bg-zinc-800 hover:border-zinc-600"
      }`}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      {/* Thumbnail area */}
      <div className="aspect-square bg-zinc-900 flex items-center justify-center relative">
        {isImage ? (
          <img
            src={api.mediaUrl(asset.filePath)}
            alt={asset.prompt || asset.fileName}
            className="w-full h-full object-cover"
            loading="lazy"
          />
        ) : (
          <span className="text-2xl">{icon}</span>
        )}
        {asset.favorite === 1 && (
          <span className="absolute top-0.5 right-0.5 text-amber-400 text-xs">{"\u2605"}</span>
        )}
      </div>
      {/* Label */}
      <div className="px-1 py-0.5">
        <div className="text-[10px] text-zinc-300 truncate">{promptSnippet}</div>
        <div className="text-[9px] text-zinc-500">{formatAge(asset.createdAt)}</div>
      </div>
    </div>
  );
}
