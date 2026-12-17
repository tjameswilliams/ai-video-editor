import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import sourceLocationPlugin from "../infographics/buildPlugins/sourceLocationPlugin";

export default defineConfig({
  plugins: [
    react({
      babel: {
        // The plugin self-filters to `infographics/custom/<hash>/index.tsx`
        // so unrelated client files stay untouched. See the plugin file for
        // the rationale and loc encoding.
        plugins: [sourceLocationPlugin],
      },
    }),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      infographics: path.resolve(__dirname, "../infographics"),
    },
  },
  server: {
    // AVE_CLIENT_PORT / AVE_PORT let a launcher (mac-command-center) move the
    // client and API to alternate ports when the defaults are taken.
    port: Number(process.env.AVE_CLIENT_PORT) || 5176,
    strictPort: !!process.env.AVE_CLIENT_PORT,
    proxy: {
      "/api": {
        target: `http://localhost:${process.env.AVE_PORT || 3084}`,
        changeOrigin: true,
        timeout: 0,
        proxyTimeout: 0,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            req.socket?.setTimeout(0);
            req.socket?.setKeepAlive(true);
            proxyReq.socket?.setTimeout(0);
            proxyReq.on("socket", (socket) => {
              socket.setTimeout(0);
              socket.setKeepAlive(true);
            });
          });
          proxy.on("proxyRes", (proxyRes, _req, res) => {
            res.socket?.setTimeout(0);
            proxyRes.socket?.setTimeout(0);
          });
          proxy.on("error", (err, _req, res) => {
            console.error("Proxy error:", err.message);
            if (res && "writeHead" in res) {
              (res as any).writeHead?.(502, { "Content-Type": "text/plain" });
              (res as any).end?.("Proxy error: " + err.message);
            }
          });
        },
      },
    },
  },
});
