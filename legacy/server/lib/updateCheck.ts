/**
 * Update check against the website's published release feed.
 *
 * The feed is a tiny JSON file (latest.json) the deploy script writes next to
 * the site whenever a DMG ships: { version, url, notes?, publishedAt? }. The
 * packaged app polls it through GET /api/update-check and shows a banner when
 * the published version is newer than the running one. Failures are quiet by
 * design: no network, no feed, or a malformed body all report "no update"
 * rather than surfacing an error to the user.
 */

import { getAppVersion } from "./config";

const FEED_URL = process.env.AVE_UPDATE_FEED_URL || "https://getaivideoeditor.com/latest.json";
/** From this version on the feed announces the Rust app, a separate app with a
    library of its own, not an update that opens this app's projects. */
const NEW_APP_FROM = "0.2.0";
const FETCH_TIMEOUT_MS = 5_000;
// Re-check at most every 6 hours per process; the app also only asks once per
// launch, so this mainly guards a long-lived dev server.
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export interface UpdateStatus {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  /** Where the user goes to get the update (the site's download page). */
  url: string | null;
  notes: string | null;
  /** The published version is the new Rust app, which installs next to this
      one and does not open its projects. */
  newApp: boolean;
}

/**
 * Compare dotted numeric versions ("0.1.2" style). Returns negative when a<b,
 * 0 when equal, positive when a>b. Non-numeric segments compare as 0, so a
 * malformed feed version can never claim to be newer than a real one on the
 * strength of garbage input.
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.trim().replace(/^v/i, "").split(".");
  const pb = b.trim().replace(/^v/i, "").split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = parseInt(pa[i] ?? "0", 10) || 0;
    const nb = parseInt(pb[i] ?? "0", 10) || 0;
    if (na !== nb) return na - nb;
  }
  return 0;
}

/** Shape a feed payload + current version into the API response. */
export function buildUpdateStatus(
  current: string,
  feed: { version?: unknown; url?: unknown; notes?: unknown } | null,
): UpdateStatus {
  const latest = typeof feed?.version === "string" && feed.version.trim() ? feed.version.trim() : null;
  const updateAvailable = latest != null && compareVersions(latest, current) > 0;
  return {
    current,
    latest,
    updateAvailable,
    url: updateAvailable && typeof feed?.url === "string" && feed.url ? feed.url : updateAvailable ? "https://getaivideoeditor.com/download" : null,
    notes: updateAvailable && typeof feed?.notes === "string" && feed.notes ? feed.notes : null,
    newApp: updateAvailable && latest != null && compareVersions(latest, NEW_APP_FROM) >= 0,
  };
}

let cached: { status: UpdateStatus; at: number } | null = null;

export async function checkForUpdate(): Promise<UpdateStatus> {
  const current = getAppVersion();
  if (cached && Date.now() - cached.at < CACHE_TTL_MS && cached.status.current === current) {
    return cached.status;
  }

  let feed: { version?: unknown; url?: unknown; notes?: unknown } | null = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(FEED_URL, { signal: ctrl.signal });
      if (res.ok) feed = await res.json();
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Offline, DNS failure, timeout: quietly report no update.
  }

  const status = buildUpdateStatus(current, feed);
  cached = { status, at: Date.now() };
  return status;
}
