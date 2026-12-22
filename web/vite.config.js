import { defineConfig } from "vite";

export default defineConfig({
  worker: { format: "es" },
  build: {
    target: "es2020",
    chunkSizeWarningLimit: 12000, // OpenCV.js is one large file, loaded only when stitching
    emptyOutDir: false,           // the player build put dist/player/ there first
  },
});
