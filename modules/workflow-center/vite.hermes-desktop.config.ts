import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  plugins: [react()],
  build: {
    outDir: "dist-hermes-desktop",
    lib: { entry: fileURLToPath(new URL("./src/hermes-desktop/plugin.jsx", import.meta.url)), formats: ["es"], fileName: () => "plugin.js" },
    rollupOptions: { external: ["@hermes/plugin-sdk", "react", "react/jsx-runtime"] },
  },
});
