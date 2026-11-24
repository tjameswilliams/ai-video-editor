const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  isElectron: true,
  getVersion: () => process.env.npm_package_version || "0.1.0",
  // Shared secret for mutating /api requests (see server/index.ts middleware).
  // Fetched synchronously so it's available before the renderer's first fetch.
  apiToken: ipcRenderer.sendSync("get-api-token"),
  // Ask the main process to trigger the macOS camera/microphone permission
  // prompt (no-op -> true on other platforms). Used by the in-app recorder.
  requestMediaAccess: (type) => ipcRenderer.invoke("request-media-access", type),
  // Capture a region of the window as a JPEG into ~/Downloads (see main.ts).
  saveFrameCapture: (req) => ipcRenderer.invoke("save-frame-capture", req),
});
