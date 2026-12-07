import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  plugins: [react()],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: "dist-hermes",
    lib: {
      entry: fileURLToPath(new URL("./src/hermes-webui/entry.jsx", import.meta.url)),
      name: "NewmaHermesBoard", formats: ["iife"], fileName: () => "board.js", cssFileName: "board",
    },
    commonjsOptions: { include: [/node_modules/, /integrations\/newma-webui\/static\/session_board\.js$/] },
  },
});
