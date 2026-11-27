import react from "@vitejs/plugin-react";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig } from "vite";

const require = createRequire(import.meta.url);
export default defineConfig({
  base: process.env.VITE_BASE_PATH || "/mod-runtime/workflow-center/",
  resolve: { alias: { "@pdfjs-cmaps": join(dirname(require.resolve("pdfjs-dist/package.json")), "cmaps") } },
  plugins: [react()],
  server: {
    proxy: {
      "/api": { target: process.env.VITE_API_PROXY_TARGET || "http://127.0.0.1:18960", ws: true },
    },
  },
});
