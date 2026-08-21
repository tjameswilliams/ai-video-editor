import { join } from "path";
import { existsSync, mkdirSync, readFileSync } from "fs";

let dataDir = process.cwd();
let ffmpegPath = "ffmpeg";
let ffprobePath = "ffprobe";
let migrationsDir = "";
let apiPort: number | null = null;
let chromeExecutablePath: string | null = null;
let apiToken: string | null = null;
let appVersion: string | null = null;

export function configure(opts: {
  dataDir: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  migrationsDir?: string;
  chromeExecutablePath?: string | null;
  apiToken?: string | null;
  appVersion?: string;
}) {
  dataDir = opts.dataDir;
  if (opts.ffmpegPath) ffmpegPath = opts.ffmpegPath;
  if (opts.ffprobePath) ffprobePath = opts.ffprobePath;
  if (opts.migrationsDir) migrationsDir = opts.migrationsDir;
  if (opts.chromeExecutablePath !== undefined) chromeExecutablePath = opts.chromeExecutablePath;
  if (opts.apiToken !== undefined) apiToken = opts.apiToken;
  if (opts.appVersion) appVersion = opts.appVersion;

  // Ensure directories exist
  const uploads = getUploadsDir();
  if (!existsSync(uploads)) {
    mkdirSync(uploads, { recursive: true });
  }
}

export function getDataDir(): string {
  return dataDir;
}

export function getDbPath(): string {
  return join(dataDir, "data.db");
}

export function getUploadsDir(): string {
  return join(dataDir, "uploads");
}

export function getFfmpegPath(): string {
  return ffmpegPath;
}

export function getFfprobePath(): string {
  return ffprobePath;
}

export function getMigrationsDir(): string {
  return migrationsDir;
}

/**
 * Absolute path to the Chrome Headless Shell binary Remotion should render
 * with. Set by the Electron main process: the packaged app ships Chrome in
 * Resources/ and must never rely on Remotion's runtime download (its cache
 * path resolves from cwd, which is "/" for a launched .app). Null means
 * "let Remotion resolve it" - correct in dev, where the download cache in
 * node_modules/.remotion works.
 */
export function getChromeExecutablePath(): string | null {
  return chromeExecutablePath;
}

/**
 * Shared secret required (as the x-ave-token header) for mutating /api
 * requests. Set by the Electron main process at startup and handed to the
 * renderer through the preload bridge - a hostile web page on another origin
 * can't read it, so it can't fire authenticated cross-site requests at the
 * local port. Null (dev servers) disables the check.
 */
export function getApiToken(): string | null {
  return apiToken;
}

/**
 * The running app's version, for the update check. The Electron main process
 * passes app.getVersion() through configure(); a dev server falls back to the
 * repo's package.json (cwd is the project root under `bun run dev`).
 */
export function getAppVersion(): string {
  if (appVersion) return appVersion;
  try {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8"));
    if (typeof pkg.version === "string" && pkg.version) {
      appVersion = pkg.version;
      return pkg.version;
    }
  } catch {}
  return "0.0.0";
}

/**
 * Record the port the API is actually bound to. In Bun-direct mode this is
 * the hardcoded constant from server/index.ts. In Electron the port is
 * picked dynamically (`net.createServer().listen(0)`), and that's the only
 * place it's known. Server-side consumers (notably the Remotion overlay
 * renderer, which spins up Chromium pointed at /api/uploads/...) read it
 * via getApiOrigin().
 */
export function setApiPort(port: number): void {
  apiPort = port;
}

export function getApiOrigin(): string | null {
  if (apiPort === null) return null;
  return `http://127.0.0.1:${apiPort}`;
}
