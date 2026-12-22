import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    // Mirror the `@/*` path alias from tsconfig.app.json.
    tsconfigPaths: true,
  },
  build: {
    // WebGPU-capable browsers all support top-level await and modern syntax.
    target: "es2023",
    // Two pages: Mercury, and the tower.
    rolldownOptions: { input: ["index.html", "tower.html"] },
  },
});
