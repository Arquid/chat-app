import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    setupFiles: ["./vitest.setup.js"],
    globals: true,
    // `npm run test:coverage`. Only code that runs inside the test process is
    // measured; tests that start the server as a separate process (see
    // helpers/serverProcess.js) check behaviour but do not add to coverage.
    coverage: {
      provider: "v8",
      include: ["server/**/*.js", "src/**/*.{js,jsx}"],
      exclude: ["**/__tests__/**", "src/main.jsx"],
      reporter: ["text-summary", "text", "html"],
      // CI fails when the server code is covered less than this. The floor sits a
      // little under what is measured today, so it catches a drop, not noise.
      thresholds: {
        "server/**/*.js": { statements: 90, branches: 85, functions: 90, lines: 90 },
      },
    },
  },
});
