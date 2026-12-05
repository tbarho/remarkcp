import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname) },
  },
  test: {
    environment: "node",
    // Postgres-backed suites share one database.
    fileParallelism: false,
    coverage: {
      provider: "v8",
      include: [
        "app/api/index/route.ts",
        "lib/auth.ts",
        "lib/page-index/**/*.ts",
      ],
      reporter: [["text", { skipFull: false }]],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    },
  },
});
