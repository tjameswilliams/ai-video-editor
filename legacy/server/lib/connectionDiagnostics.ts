/**
 * Turn low-level fetch/connect failures into messages a person can act on.
 * "fetch failed" against localhost:8188 becomes "Nothing is answering at
 * http://localhost:8188 - is ComfyUI running?". Shared by the preflight
 * endpoint, the ComfyUI client, and anywhere else that talks to a
 * user-configured service.
 */

/** Known local services by port, for actionable connection-refused messages. */
const LOCAL_SERVICES: Record<string, string> = {
  "11434": "Ollama",
  "1234": "LM Studio",
  "8080": "llama.cpp",
  "8000": "vLLM",
  "8188": "ComfyUI",
};

export function diagnoseConnectionError(err: unknown, baseUrl: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  let host = "";
  let port = "";
  try {
    const u = new URL(baseUrl);
    host = u.hostname;
    port = u.port || (u.protocol === "https:" ? "443" : "80");
  } catch {
    return msg;
  }
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0";
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket|network|terminated|aborted/i.test(msg)) {
    if (isLocal) {
      const service = LOCAL_SERVICES[port];
      return `Nothing is answering at ${baseUrl}${service ? ` - is ${service} running?` : " - is the local server started?"}`;
    }
    return `Could not reach ${host} - check your internet connection and the configured URL.`;
  }
  if (/401|403|invalid.*key|unauthorized|authentication/i.test(msg)) {
    return `The server at ${host} rejected the API key - double-check the key in Settings.`;
  }
  if (/404|model.*not.*found|does not exist/i.test(msg)) {
    return `The endpoint responded, but rejected the configured model: ${msg}`;
  }
  return msg;
}
