// The exported tour's player: one plain script + one stylesheet, no modules,
// so a tour works from any static host.
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  build: {
    outDir: "dist/player",
    emptyOutDir: true,
    target: "es2018",
    cssCodeSplit: false,
    lib: { entry: "src/player-entry.js", name: "EasyTourPlayer", formats: ["iife"], fileName: () => "player.js", cssFileName: "player" },
  },
});
