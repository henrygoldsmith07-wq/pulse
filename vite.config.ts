import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [react()],
  // Relative, like Arise and French Practice, so the build works at the site
  // root and under a path prefix without being rebuilt for either. Pulse holds
  // its view state in memory rather than the URL, so there are no deep links to
  // resolve against a base. See apps/ecosystem-shell/README.md.
  base: "./",
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      output: {
        // React and React DOM change far less often than the engine or the UI,
        // so they are split into their own long-lived chunks. A deploy that
        // only touches src/ then leaves the framework bytes in the browser's
        // HTTP cache and the app chunk shrinks to the code that actually
        // changed. Measured on this tree: the app chunk goes from 704 kB to
        // 509 kB and react-dom becomes a stable 185 kB file.
        manualChunks(id: string) {
          if (id.includes("node_modules/react-dom") || id.includes("node_modules/scheduler")) {
            return "react-dom";
          }
          if (id.includes("node_modules/react/")) return "react";
          return undefined;
        },
      },
    },
  },
});
