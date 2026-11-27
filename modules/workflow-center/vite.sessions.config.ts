import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Static-only delivery for older Desk servers; no workflow backend is mounted.
const require = createRequire(import.meta.url);
export default defineConfig({
  root: fileURLToPath(new URL("./session-board", import.meta.url)),
  base: "/mod-runtime/workflow-center/",
  resolve: { alias: { "@pdfjs-cmaps": join(dirname(require.resolve("pdfjs-dist/package.json")), "cmaps") } },
  plugins: [react()],
  build: { outDir: "../dist-sessions", emptyOutDir: true },
});
