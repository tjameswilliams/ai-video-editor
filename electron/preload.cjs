const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  isElectron: true,
  getVersion: () => process.env.npm_package_version || "0.1.0",
  // Ask the main process to trigger the macOS camera/microphone permission
  // prompt (no-op -> true on other platforms). Used by the in-app recorder.
  requestMediaAccess: (type) => ipcRenderer.invoke("request-media-access", type),
});
