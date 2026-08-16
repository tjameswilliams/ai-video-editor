import { app } from "electron";
import path from "path";
import { existsSync } from "fs";

/**
 * Resolve the Chrome Headless Shell binary for Remotion rendering.
 *
 * Packaged: shipped via extraResources (see electron-builder.yml) at
 * Resources/chrome-headless-shell/. Remotion's own downloader is unusable
 * in a packaged app - its cache dir resolves by walking up from cwd (which
 * is "/" for a launched .app) looking for a package.json, and the fallback
 * lands in an unwritable location.
 *
 * Dev: use the copy Remotion has already downloaded into
 * node_modules/.remotion if present, otherwise return null so Remotion
 * downloads it on first render as before.
 */
export function getChromeExecutablePath(): string | null {
  const binaryName =
    process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";

  if (app.isPackaged) {
    return path.join(process.resourcesPath, "chrome-headless-shell", binaryName);
  }

  const platformDir =
    process.platform === "darwin"
      ? process.arch === "arm64"
        ? "mac-arm64"
        : "mac-x64"
      : process.platform === "linux"
        ? process.arch === "arm64"
          ? "linux-arm64"
          : "linux64"
        : "win64";

  const devPath = path.join(
    __dirname,
    "..",
    "..",
    "node_modules",
    ".remotion",
    "chrome-headless-shell",
    platformDir,
    `chrome-headless-shell-${platformDir}`,
    binaryName,
  );
  return existsSync(devPath) ? devPath : null;
}
