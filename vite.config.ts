import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    // Mirror the `@/*` path alias from tsconfig.app.json.
    tsconfigPaths: true,
  },
  build: {
    // WebGPU-capable browsers all support top-level await and modern syntax.
    target: "es2023",
    // The front page, and one page for each of the two pieces.
    rolldownOptions: { input: ["index.html", "flight.html", "tower.html"] },
  },
});
