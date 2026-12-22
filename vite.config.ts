import { defineConfig } from "vitest/config";

export default defineConfig({
  // Relative asset URLs so the built site works from any GitHub Pages sub-path.
  base: "./",
  publicDir: "public",
  build: {
    outDir: "docs",
    emptyOutDir: true,
    target: "es2022",
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
