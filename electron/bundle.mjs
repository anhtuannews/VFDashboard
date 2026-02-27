/**
 * Bundle Electron main process code with esbuild.
 *
 * Produces a single `main.bundle.mjs` that includes all electron/* modules
 * and npm dependencies (mqtt, etc.) — no node_modules needed in the asar.
 */

import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["electron/main.js"],
  bundle: true,
  outfile: "electron/main.bundle.mjs",
  platform: "node",
  target: "node22",
  format: "esm",
  // Electron built-in modules are external (provided by Electron runtime)
  external: ["electron"],
  // Tree-shake unused code
  treeShaking: true,
  minify: true,
  legalComments: "none",
  sourcemap: false,
  banner: {
    js: "// Bundled Electron main process — do not edit directly\n" +
        "import { createRequire } from 'node:module';\n" +
        "const require = createRequire(import.meta.url);\n",
  },
});

console.log("[esbuild] electron/main.bundle.mjs created");
