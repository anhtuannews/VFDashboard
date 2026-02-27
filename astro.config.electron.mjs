// @ts-check
import { defineConfig } from "astro/config";
import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";
import node from "@astrojs/node";

/**
 * Astro config for Electron build.
 *
 * Uses default "static" mode + node adapter.
 * Pages with `prerender = true` (index, login) → static HTML in dist-electron/client/
 * API routes with `prerender = false` → server bundle (ignored by Electron)
 */
export default defineConfig({
  adapter: node({ mode: "standalone" }),
  outDir: "./dist-electron",
  devToolbar: {
    enabled: false,
  },
  integrations: [react()],
  vite: {
    define: {
      __ELECTRON_BUILD__: "true",
    },
    plugins: [tailwindcss()],
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes("node_modules")) return;
            if (id.includes("/react/") || id.includes("/react-dom/") || id.includes("/scheduler/")) {
              return "vendor-react";
            }
            if (id.includes("/leaflet/") || id.includes("/react-leaflet/")) {
              return "vendor-map";
            }
            if (id.includes("/mqtt/")) {
              return "vendor-mqtt";
            }
          },
        },
      },
    },
  },
});
