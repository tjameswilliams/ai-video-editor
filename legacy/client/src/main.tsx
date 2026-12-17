import React from "react";
import * as ReactNS from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";
import * as Remotion from "remotion";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
// Must run before anything issues a fetch - installs the API auth header.
import "./lib/apiAuth";

// Expose React/Remotion singletons to dynamically-imported custom Remotion
// components. The /_modules/ bridges (referenced by the importmap in
// index.html) re-export from this global so the dynamic component shares
// hooks + Player context with the host instead of mounting a second copy.
declare global {
  // eslint-disable-next-line no-var
  var __APP_BRIDGES__: {
    react: typeof ReactNS;
    "react/jsx-runtime": typeof ReactJsxRuntime;
    remotion: typeof Remotion;
  } | undefined;

  interface Window {
    /** Exposed by electron/preload.cjs when running inside the desktop app. */
    electronAPI?: {
      isElectron: boolean;
      getVersion: () => string;
      requestMediaAccess?: (type: "camera" | "microphone") => Promise<boolean>;
      saveFrameCapture?: (req: {
        rect: { x: number; y: number; width: number; height: number };
        width: number;
        height: number;
        fileName: string;
      }) => Promise<string>;
    };
  }
}
globalThis.__APP_BRIDGES__ = {
  react: ReactNS,
  "react/jsx-runtime": ReactJsxRuntime,
  remotion: Remotion,
};

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
