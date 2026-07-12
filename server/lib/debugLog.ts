/**
 * Verbose export/generation tracing. Off by default so a normal render doesn't
 * spew full ffmpeg filtergraphs, argv, and per-clip timing (which also leaks
 * internal paths) into the logs. Enable with AVE_DEBUG=1 (or AVE_DEBUG_EXPORT=1)
 * when diagnosing an export.
 */
export const DEBUG_EXPORT = !!(process.env.AVE_DEBUG || process.env.AVE_DEBUG_EXPORT);

export function debugExport(...args: unknown[]): void {
  if (DEBUG_EXPORT) console.log(...args);
}
