/**
 * Attach the Electron-issued API token to every same-origin /api request.
 *
 * The server (server/index.ts) rejects mutating /api calls without the
 * x-ave-token header when a token is configured. Rather than threading a
 * header through every fetch call site (api/client.ts, chatStream.ts,
 * upload paths, settings panels), install one interceptor at startup. In
 * dev (plain browser via Vite) there is no electronAPI and no token - the
 * interceptor is a no-op and the server doesn't enforce.
 */

const token = (window as unknown as { electronAPI?: { apiToken?: string } }).electronAPI?.apiToken;

if (token) {
  const originalFetch = window.fetch.bind(window);
  const authedFetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("/api/")) {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      headers.set("x-ave-token", token);
      return originalFetch(input, { ...init, headers });
    }
    return originalFetch(input, init);
  };
  // Node's fetch type adds a `preconnect` static that a plain function lacks.
  window.fetch = authedFetch as typeof window.fetch;
}

export {};
