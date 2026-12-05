import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname) },
  },
  test: {
    environment: "node",
    coverage: {
      provider: "v8",
      include: [
        "app/mcp/route.ts",
        "app/mcp/results.ts",
        "app/mcp/write-tools.ts",
        "lib/remarkable/pdf.ts",
        "lib/remarkable/write.ts",
      ],
      reporter: [["text", { skipFull: false }]],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    },
  },
});
