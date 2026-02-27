// @ts-check
import { defineConfig } from "astro/config";

import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";

import cloudflare from "@astrojs/cloudflare";

// https://astro.build/config
export default defineConfig({
  output: "server",
  devToolbar: {
    enabled: false,
  },
  integrations: [react()],

  vite: {
    define: {
      __ELECTRON_BUILD__: "false",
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

  adapter: cloudflare({
    imageService: "compile",
    sessionKVBindingName: "VFDashboard",
  }),
});
