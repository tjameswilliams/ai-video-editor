import { useEffect, useRef, useState, useCallback } from "react";
import { useStore } from "./store";
import { SidebarPane } from "./components/sidebar/SidebarPane";
import { EditorPane } from "./components/editor/EditorPane";
import { ChatPane } from "./components/chat/ChatPane";
import { SettingsModal } from "./components/SettingsModal";
import { ProjectSettingsModal } from "./components/ProjectSettingsModal";
import { ExportDialog } from "./components/ExportDialog";
import { StyleguidePickerButton } from "./components/styleguide/StyleguidePickerPopover";
import { OnboardingWizard } from "./components/OnboardingWizard";
import { PreflightStatus } from "./components/PreflightStatus";
import { UpdateBanner } from "./components/UpdateBanner";
import { startAppEvents } from "./lib/appEvents";
import { IconButton } from "./components/ui/IconButton";
import { Icon } from "./components/ui/Icon";

// The project open when the app last closed, restored on next launch.
const LAST_PROJECT_KEY = "ave:lastProjectId";

export default function App() {
  const project = useStore((s) => s.project);
  const loadProjects = useStore((s) => s.loadProjects);
  const projects = useStore((s) => s.projects);
  const loadProject = useStore((s) => s.loadProject);
  const activeStyleguideId = useStore((s) => s.activeStyleguideId);
  const activeStyleguide = useStore((s) => s.activeStyleguide);
  const loadStyleguide = useStore((s) => s.loadStyleguide);
  const loadStyleguides = useStore((s) => s.loadStyleguides);
  const showSettings = useStore((s) => s.showSettings);
  const showProjectSettings = useStore((s) => s.showProjectSettings);
  const showExportDialog = useStore((s) => s.showExportDialog);
  const loadSettings = useStore((s) => s.loadSettings);
  const settings = useStore((s) => s.settings);
  const settingsLoaded = useStore((s) => s.settingsLoaded);
  const initializedRef = useRef(false);

  // First run: no LLM has ever been configured and the wizard was never
  // completed. Existing installs (any saved apiKey/apiBaseUrl) skip it.
  // Latched into state because the wizard's own credential save flips the
  // condition mid-flow - it stays mounted until it reports done.
  const needsOnboarding =
    settingsLoaded &&
    settings.onboardingComplete !== "true" &&
    !settings.apiKey &&
    !settings.apiBaseUrl;
  const [onboarding, setOnboarding] = useState(false);
  useEffect(() => {
    if (needsOnboarding) setOnboarding(true);
  }, [needsOnboarding]);

  const [sidebarWidth, setSidebarWidth] = useState(220);
  const [chatWidth, setChatWidth] = useState(380);
  const dragging = useRef<{ target: "sidebar" | "chat"; startX: number; startW: number } | null>(null);

  const loadFolders = useStore((s) => s.loadFolders);

  useEffect(() => {
    loadProjects();
    loadFolders();
    loadSettings();
    loadStyleguides();
    // Live change feed: projects, assets, and runs created outside this
    // window (external agents over MCP) show up without a reload.
    return startAppEvents();
  }, []);

  useEffect(() => {
    if (initializedRef.current || projects.length === 0) return;
    initializedRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const urlStyleguideId = params.get("styleguide");
    if (urlStyleguideId) {
      loadStyleguide(urlStyleguideId);
      return;
    }
    // Precedence: explicit URL param (deep link / browser reload), then the
    // project that was open when the app last closed, then the first project.
    // The stored id may point at a since-deleted project, hence the find guard.
    const urlProjectId = params.get("project");
    const lastProjectId = localStorage.getItem(LAST_PROJECT_KEY);
    const targetId =
      (urlProjectId && projects.find((p) => p.id === urlProjectId)?.id) ??
      (lastProjectId && projects.find((p) => p.id === lastProjectId)?.id) ??
      projects[0].id;
    loadProject(targetId);
  }, [projects]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (activeStyleguideId) {
      url.searchParams.set("styleguide", activeStyleguideId);
      url.searchParams.delete("project");
    } else if (project) {
      url.searchParams.set("project", project.id);
      url.searchParams.delete("styleguide");
      // Remembered across launches: the packaged app loads with no URL params,
      // so this is what reopens the project you were working on.
      localStorage.setItem(LAST_PROJECT_KEY, project.id);
    } else {
      return;
    }
    window.history.replaceState({}, "", url.toString());
  }, [project, activeStyleguideId]);

  const onMouseDown = useCallback((target: "sidebar" | "chat", e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = {
      target,
      startX: e.clientX,
      startW: target === "sidebar" ? sidebarWidth : chatWidth,
    };
    const onMove = (ev: MouseEvent) => {
      if (!dragging.current) return;
      const dx = ev.clientX - dragging.current.startX;
      if (dragging.current.target === "sidebar") {
        setSidebarWidth(Math.max(160, Math.min(400, dragging.current.startW + dx)));
      } else {
        setChatWidth(Math.max(280, Math.min(600, dragging.current.startW - dx)));
      }
    };
    const onUp = () => {
      dragging.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [sidebarWidth, chatWidth]);

  return (
    <div className="h-screen flex flex-col bg-zinc-950 text-zinc-100 overflow-hidden">
      {/* Top bar */}
      <div
        className="h-11 flex items-center gap-2 px-3 border-b border-border-subtle shrink-0"
        style={{
          background: "linear-gradient(180deg, #1c1c20 0%, #16161a 100%)",
          boxShadow:
            "0 1px 0 rgba(255,255,255,0.02) inset, 0 1px 0 rgba(0,0,0,0.4)",
        }}
      >
        <BrandLogo />
        <span className="text-[12px] font-medium text-fg-2 tracking-tight">AI Studio</span>

        {(activeStyleguide || project) && (
          <div className="flex items-center gap-1.5 ml-2 min-w-0">
            <Icon name="folder" size={12} className="text-fg-subtle shrink-0" />
            {activeStyleguide ? (
              <>
                <span className="text-[12px] text-fg-muted">Styleguides</span>
                <span className="text-[12px] text-border-default">/</span>
                <span
                  className="text-[12px] font-medium text-fg-2 truncate"
                  style={{ maxWidth: 240 }}
                >
                  {activeStyleguide.name}
                </span>
              </>
            ) : project ? (
              <span
                className="text-[12px] font-medium text-fg-2 truncate"
                style={{ maxWidth: 240 }}
              >
                {project.name}
              </span>
            ) : null}
          </div>
        )}

        {project && !activeStyleguideId && <SavedPill />}

        <div className="flex-1" />
        <UpdateBanner />
        {project && !activeStyleguideId && <StyleguidePickerButton />}
        {project && !activeStyleguideId && (
          <IconButton
            icon="sliders"
            tooltip="Project settings"
            size="sm"
            onClick={() => useStore.getState().setShowProjectSettings(true)}
          />
        )}
        <PreflightStatus />
        <IconButton
          icon="settings"
          tooltip="Settings"
          size="sm"
          onClick={() => useStore.getState().setShowSettings(true)}
        />
      </div>

      {/* Main content */}
      <div className="flex flex-1 min-h-0">
        {/* Sidebar */}
        <div style={{ width: sidebarWidth }} className="shrink-0 border-r border-zinc-800 bg-zinc-900">
          <SidebarPane />
        </div>

        {/* Sidebar resize handle */}
        <div
          className="w-1 cursor-col-resize hover:bg-blue-500/30 active:bg-blue-500/50 shrink-0"
          onMouseDown={(e) => onMouseDown("sidebar", e)}
        />

        {/* Editor (main area) */}
        <div className="flex-1 min-w-0">
          <EditorPane />
        </div>

        {/* Chat resize handle */}
        <div
          className="w-1 cursor-col-resize hover:bg-blue-500/30 active:bg-blue-500/50 shrink-0"
          onMouseDown={(e) => onMouseDown("chat", e)}
        />

        {/* Chat */}
        <div style={{ width: chatWidth }} className="shrink-0 border-l border-zinc-800 bg-zinc-900">
          <ChatPane />
        </div>
      </div>

      {onboarding && <OnboardingWizard onDone={() => setOnboarding(false)} />}
      {showSettings && <SettingsModal />}
      {showProjectSettings && <ProjectSettingsModal />}
      {showExportDialog && <ExportDialog />}
    </div>
  );
}

function BrandLogo() {
  return (
    <div
      className="relative w-[22px] h-[22px] rounded-[5px] shrink-0 flex items-center justify-center"
      style={{ background: "var(--brand-gradient)" }}
      aria-hidden="true"
    >
      <div className="absolute inset-[2px] rounded-[3px] bg-white/5 border border-white/10" />
      <svg
        className="relative"
        width="9"
        height="9"
        viewBox="0 0 24 24"
        fill="white"
      >
        <path d="M6 4l14 8-14 8z" />
      </svg>
    </div>
  );
}

function SavedPill() {
  return (
    <div
      className="ml-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] text-[9.5px] font-semibold uppercase tracking-[0.05em]"
      style={{
        color: "#10b981",
        background: "rgba(16,185,129,0.1)",
        border: "1px solid rgba(16,185,129,0.25)",
      }}
    >
      <span
        className="block w-[5px] h-[5px] rounded-full"
        style={{
          background: "#10b981",
          boxShadow: "0 0 6px #10b981",
        }}
      />
      Saved
    </div>
  );
}
