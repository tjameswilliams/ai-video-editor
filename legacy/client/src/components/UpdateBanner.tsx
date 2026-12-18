import { useEffect, useState } from "react";
import { api } from "../api/client";

// Remembers which version's banner the user dismissed, so a dismissal holds
// across launches until a NEWER version ships (then the banner returns).
const DISMISSED_KEY = "ave:dismissedUpdateVersion";

/**
 * "Update available" pill for the top bar. Asks the local server once per
 * launch whether the website has published a newer version; the server
 * answers quietly (offline or no feed just means no banner). Clicking opens
 * the site's download page in the user's browser - the Electron main process
 * routes non-local links through shell.openExternal.
 */
export function UpdateBanner() {
  const [update, setUpdate] = useState<{ latest: string; url: string; newApp: boolean } | null>(null);

  useEffect(() => {
    let stale = false;
    api
      .checkForUpdate()
      .then((res) => {
        if (stale || !res.updateAvailable || !res.latest) return;
        if (localStorage.getItem(DISMISSED_KEY) === res.latest) return;
        setUpdate({
          latest: res.latest,
          url: res.url || "https://getaivideoeditor.com/download",
          newApp: res.newApp === true,
        });
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, []);

  if (!update) return null;

  return (
    <div
      className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-[4px] text-[10px] font-medium"
      style={{
        color: "#60a5fa",
        background: "rgba(59,130,246,0.1)",
        border: "1px solid rgba(59,130,246,0.3)",
      }}
    >
      <a
        href={update.url}
        target="_blank"
        rel="noopener noreferrer"
        className="hover:underline"
        title={
          update.newApp
            ? `AI Video Editor ${update.latest} is a new native app. It installs next to this one and starts with a fresh library, so keep this app for your existing projects. Open the download page`
            : `Version ${update.latest} is available - open the download page`
        }
      >
        {update.newApp ? `New app available: v${update.latest}` : `Update available: v${update.latest}`}
      </a>
      <button
        onClick={() => {
          localStorage.setItem(DISMISSED_KEY, update.latest);
          setUpdate(null);
        }}
        className="ml-0.5 px-0.5 text-blue-300/60 hover:text-blue-200"
        title="Dismiss until the next release"
        aria-label="Dismiss update notice"
      >
        ×
      </button>
    </div>
  );
}
