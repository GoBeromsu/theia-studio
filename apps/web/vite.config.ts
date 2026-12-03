import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

// The app calls the C7 server under the relative /api base (so API paths such as /settings never collide with
// screen paths). The dev and preview servers proxy /api to STUDIO_API_URL: the real server (WS1) or, in e2e, the
// fake server. No port is fixed in code. A production build needs no API URL. The proxy rewrites Host to the target.
function apiProxy(): Record<string, ProxyOptions> {
  const target = process.env.STUDIO_API_URL;
  if (!target) throw new Error("STUDIO_API_URL must be set to the Studio API server URL");
  // changeOrigin: the server's local guard accepts only its own loopback Host, not the web UI's.
  return { "/api": { target, changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") } };
}

export default defineConfig(({ command, isPreview }) => {
  const serving = command === "serve";
  const proxy = serving ? apiProxy() : undefined;
  return {
    // Tailwind v4 compiles src/editor/tailwind.css only (no preflight, utilities scoped to .ed-app); the legacy pages get no Tailwind CSS.
    plugins: [react(), tailwindcss()],
    server: serving && !isPreview ? { proxy } : undefined,
    preview: serving && isPreview ? { proxy } : undefined,
  };
});
