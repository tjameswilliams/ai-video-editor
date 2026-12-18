import { app, BrowserWindow, Menu, dialog, session, systemPreferences, ipcMain, shell } from "electron";
import path from "path";
import net from "net";
import { existsSync, mkdirSync, cpSync, readFileSync, writeFileSync, symlinkSync } from "fs";
import { randomBytes } from "crypto";

// Per-launch shared secret for mutating API requests. Generated before the
// server starts, handed to the renderer through the preload bridge (sync IPC,
// see preload.cjs) and to the server via configure(). See server/index.ts for
// the enforcement middleware.
const apiToken = randomBytes(32).toString("hex");

// The Rust app is "AI Video Editor" now. This one is renamed so both can be
// installed, but keeps the data folder it always had (Application Support/
// AI Video Editor), which the name would otherwise move. The Rust app's library
// is in "AI Video Editor Native", so the two never share files.
const APP_NAME = "AI Video Editor Legacy";
app.setName(APP_NAME);
app.setPath("userData", path.join(app.getPath("appData"), "AI Video Editor"));

// AVE_DATA_DIR overrides BOTH the server's data dir (DB + uploads) AND
// Electron's userData (Chromium profile lockfiles, cookies). Without
// redirecting userData, a second instance would fail to launch with a
// "profile in use" error from Chromium's Singleton lock. Must run before
// the `ready` event fires.
if (process.env.AVE_DATA_DIR) {
  const isolated = path.resolve(process.env.AVE_DATA_DIR);
  app.setPath("userData", isolated);
}

let mainWindow: BrowserWindow | null = null;
let server: any = null;

async function getAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        reject(new Error("Could not determine port"));
      }
    });
    srv.on("error", reject);
  });
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, () => srv.close(() => resolve(true)));
  });
}

const DEFAULT_PORT = 3084;

/**
 * Prefer a stable port so saved external MCP client configs (Settings,
 * External Agents) survive restarts; a random port would invalidate them
 * every launch. Falls back to a random free port only when the preferred
 * one is occupied.
 */
async function getPreferredPort(): Promise<number> {
  const preferred = Number(process.env.AVE_PORT) || DEFAULT_PORT;
  if (await isPortFree(preferred)) return preferred;
  console.warn(`[electron] Port ${preferred} is in use; falling back to a random port. Saved external agent configs may need updating.`);
  return getAvailablePort();
}

/**
 * The packaged app bundle is signed and must never be written to (a modified
 * bundle fails Gatekeeper's signature check on next launch) - but custom
 * infographic authoring and Remotion's scoped-bundle cache both write into
 * infographics/. So on first run (and after every app update) the bundled
 * infographics/ tree is copied into userData, the server is pointed at it
 * via INFOGRAPHICS_DIR/INFOGRAPHICS_ENTRY, and the user's own custom/
 * components are preserved across reseeds.
 *
 * A node_modules symlink inside the workspace lets the runtime bundler
 * (rspack/esbuild walking up from the scoped entry file) resolve react,
 * remotion, etc. from the app's shipped node_modules.
 */
function seedInfographicsWorkspace(projectRoot: string): void {
  if (!app.isPackaged) return;

  const src = path.join(projectRoot, "infographics");
  const dest = path.join(app.getPath("userData"), "infographics");
  const stampPath = path.join(dest, ".seed-version");
  const version = app.getVersion();

  const prev = existsSync(stampPath) ? readFileSync(stampPath, "utf8") : null;
  if (prev !== version) {
    mkdirSync(dest, { recursive: true });
    cpSync(src, dest, {
      recursive: true,
      force: true,
      filter: (s) => {
        const top = path.relative(src, s).split(path.sep)[0];
        // Keep the user's authored components and never copy caches. The
        // generated registry IS copied but immediately rewritten at startup
        // to match whatever survives in dest/custom.
        return top !== "custom" && top !== ".scope-cache" && top !== "node_modules";
      },
    });
    mkdirSync(path.join(dest, "custom"), { recursive: true });
    writeFileSync(stampPath, version);
  }

  const nmLink = path.join(dest, "node_modules");
  if (!existsSync(nmLink)) {
    symlinkSync(path.join(projectRoot, "node_modules"), nmLink, "dir");
  }

  process.env.INFOGRAPHICS_DIR = dest;
  process.env.INFOGRAPHICS_ENTRY = path.join(dest, "Composition.tsx");
}

async function startServer(port: number) {
  const { configure } = await import("../server/lib/config");
  const { getFfmpegPaths } = await import("./ffmpeg-paths");
  const { getChromeExecutablePath } = await import("./chrome-paths");

  // userData has already been redirected at startup if AVE_DATA_DIR was set,
  // so this single read is correct for both the default and isolated cases.
  const dataDir = app.getPath("userData");
  const { ffmpeg, ffprobe } = getFfmpegPaths();

  const projectRoot = path.join(__dirname, "..", "..");

  // scripts/launch-electron.sh starts the unpackaged app through LaunchServices,
  // which leaves cwd at "/". The dev server code resolves a few paths
  // (infographics, package.json) against cwd, so restore the project root.
  if (!app.isPackaged) {
    try { process.chdir(projectRoot); } catch { /* keep the inherited cwd */ }
  }

  seedInfographicsWorkspace(projectRoot);

  configure({
    dataDir,
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    migrationsDir: path.join(projectRoot, "drizzle"),
    chromeExecutablePath: getChromeExecutablePath(),
    apiToken,
    appVersion: app.getVersion(),
  });

  if (app.isPackaged) {
    // Sync the workspace's generated registry with the custom components
    // actually on disk - the shipped registry reflects the build machine,
    // and a reseed may have added/removed components since it was written.
    const { rewriteCustomRegistry } = await import("../server/lib/codegen/compile");
    await rewriteCustomRegistry();
  }

  const { app: honoApp } = await import("../server/index");

  const { serveStatic } = await import("@hono/node-server/serve-static");
  const clientDistPath = path.join(projectRoot, "client", "dist");

  honoApp.use("/*", serveStatic({ root: clientDistPath }));

  honoApp.get("/*", async (c: any) => {
    const fs = await import("fs");
    const indexPath = path.join(clientDistPath, "index.html");
    if (fs.existsSync(indexPath)) {
      const html = fs.readFileSync(indexPath, "utf-8");
      return c.html(html);
    }
    return c.text("Client not built. Run: npm run build:client", 404);
  });

  const { serve } = await import("@hono/node-server");
  // server/index has already read the LAN toggle during its import above.
  const { isLanEnabled } = await import("../server/lib/remoteGuard");
  const hostname = isLanEnabled() ? "0.0.0.0" : "127.0.0.1";
  server = serve({ fetch: honoApp.fetch, port, hostname });
  const { setApiPort } = await import("../server/lib/config");
  setApiPort(port);
  console.log(`[electron] Server listening on http://localhost:${port}`);
  return port;
}

function createWindow(port: number) {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    title: APP_NAME,
    icon: path.join(__dirname, "..", "..", "build", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Links to anywhere but the local app (the update banner, docs links) open
  // in the user's browser; nothing gets a new Electron window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url)) return { action: "allow" };
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.loadURL(`http://localhost:${port}`);

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

/**
 * Allow the renderer to capture camera/microphone for the in-app recorder.
 * Two layers are involved on macOS:
 *  1. Chromium's per-site permission (granted here for "media").
 *  2. The OS-level TCC prompt. Chromium doesn't always trigger this on its own
 *     from a renderer getUserMedia call, so the renderer asks the main process
 *     (via the "request-media-access" IPC) to invoke systemPreferences right
 *     before it opens a device - i.e. only when the user presses Record, never
 *     at launch. Other permission types fall through to a deny.
 */
function configureMediaPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === "media");
  });
  ses.setPermissionCheckHandler((_wc, permission) => permission === "media");

  // Synchronous so the preload script can expose the token before any
  // renderer code runs (async would race the app's first fetches).
  ipcMain.on("get-api-token", (e) => {
    e.returnValue = apiToken;
  });

  ipcMain.handle("request-media-access", async (_e, type: "camera" | "microphone") => {
    if (process.platform !== "darwin") return true;
    // Returns true if already authorized or the user grants the prompt.
    if (systemPreferences.getMediaAccessStatus(type) === "granted") return true;
    try {
      return await systemPreferences.askForMediaAccess(type);
    } catch {
      return false;
    }
  });
}

/**
 * "Save frame" from the preview: grab the given region of the renderer
 * (exactly what the preview shows, overlays and effects included), scale it
 * to the project resolution, and write it as a JPEG into ~/Downloads.
 * Returns the saved path.
 */
function registerFrameCapture() {
  ipcMain.handle(
    "save-frame-capture",
    async (
      e,
      req: { rect: { x: number; y: number; width: number; height: number }; width: number; height: number; fileName: string },
    ) => {
      const rect = {
        x: Math.round(req.rect.x),
        y: Math.round(req.rect.y),
        width: Math.max(1, Math.round(req.rect.width)),
        height: Math.max(1, Math.round(req.rect.height)),
      };
      let image = await e.sender.capturePage(rect);
      if (req.width > 0 && req.height > 0) {
        image = image.resize({ width: Math.round(req.width), height: Math.round(req.height), quality: "best" });
      }
      const dir = app.getPath("downloads");
      const safe = (req.fileName || "frame").replace(/[^\w.-]+/g, "_").replace(/\.jpe?g$/i, "") || "frame";
      let dest = path.join(dir, `${safe}.jpg`);
      for (let i = 2; existsSync(dest); i++) dest = path.join(dir, `${safe}-${i}.jpg`);
      writeFileSync(dest, image.toJPEG(92));
      return dest;
    },
  );
}

function createMenu() {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: APP_NAME,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { role: "close" },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(async () => {
  try {
    // Set dock icon on macOS
    const iconPath = path.join(__dirname, "..", "..", "build", "icon.png");
    if (process.platform === "darwin" && app.dock) {
      const { nativeImage } = await import("electron");
      const icon = nativeImage.createFromPath(iconPath);
      if (!icon.isEmpty()) app.dock.setIcon(icon);
    }

    const port = await getPreferredPort();
    await startServer(port);
    configureMediaPermissions();
    registerFrameCapture();
    createMenu();
    createWindow(port);
  } catch (err) {
    console.error("[electron] Failed to start:", err);
    dialog.showErrorBox(
      `${APP_NAME} - Startup Error`,
      `Failed to start the application:\n\n${err instanceof Error ? err.message : String(err)}`
    );
    app.quit();
  }
});

app.on("window-all-closed", async () => {
  if (server) {
    server.close();
    server = null;
  }

  try {
    const { sqlite } = await import("../server/db/client");
    sqlite.close();
  } catch {}

  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", async () => {
  if (mainWindow === null) {
    try {
      const port = await getPreferredPort();
      await startServer(port);
      createWindow(port);
    } catch (err) {
      console.error("[electron] Failed to reactivate:", err);
    }
  }
});
